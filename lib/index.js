import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import { ToolContextUnavailableError, defineTool } from "@deepseek-ai/dsh-tools";
import { createUserMessage, boundContextSummary } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import {
	NO_START_CAPABILITIES,
	assertUsableCwd,
	settleRunResult,
	subprocessRunHandle,
} from "@deepseek-ai/dsh-subagent";
import { SharedProviderGate } from "./shared-gate.js";
import { agentOptionsFromArgs, delegationChain, splitModelLines } from "./delegation-options.js";
import { MAX_RUNS, RUNS_DIR, ensureRunsDir, planResumedRun, readRunIndex, stopRecoveredRun, upsertRunIndex } from "./run-index.js";
import { mirrorRunSession } from "./mirror-session.js";

/** run id -> cancel closure for live runs owned by this dsh process. */
const stopHandles = new Map();

//#region 元数据
/**
* 把外部订阅制 CLI 聚合为 dsh 子代理提供方。
* 每个已配置后端都会在 `ctx.subagents` 上注册为具名 `SubagentProvider`;
* 配套的委派工具(`subagent_<name>`)与模型清单工具(`list_models_<name>`)
* 由本插件自注册(不再借用 `@deepseek-ai/dsh-tool-subagent`,以便按次
* 指定模型/思考档)。后端均一次性执行:启动 CLI 子进程,
* 通过 stdin 送入提示词,再把 Claude 风格的 `stream-json` 事件流
* 收敛为 `SubagentResult`。
*/
const name = "dsh-subagent";
const inject = ["subagents", "tools", "commands"];
//#endregion

//#region CLI 路径探测
const platform = process.platform;
/** 每个内置后端的候选可执行文件路径,越具体的越靠前。 */
const KNOWN_BINARIES = {
	qoder: [
		join(homedir(), ".qoder", "bin", "qodercli", platform === "win32" ? "qodercli.exe" : "qodercli"),
	],
	qodercn: [
		join(homedir(), ".qoder-cn", "bin", "qoderclicn", platform === "win32" ? "qoderclicn.exe" : "qoderclicn"),
	],
	opencode: [
		join(homedir(), ".opencode", "bin", platform === "win32" ? "opencode.exe" : "opencode"),
	],
	pi: [
		join(homedir(), ".pi", "agent", "bin", "pi-launcher.js"),
	],
	codebuddy: [
		join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy"),
	],
	codex: [
		// 优先原生 exe:cmd 包装脚本在 detached 模式下会静默退出
		join(
			homedir(), "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "node_modules", "@openai",
			process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64",
			"vendor", process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
			"bin", "codex.exe",
		),
		join(homedir(), "AppData", "Roaming", "npm", "codex.cmd"),
		join(homedir(), "AppData", "Roaming", "npm", "codex"),
	],
	claude: [
		join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
		join(homedir(), "AppData", "Roaming", "npm", "claude.cmd"),
		join(homedir(), "AppData", "Roaming", "npm", "claude"),
	],
};
/** 内置目录都找不到时,PATH 兜底使用的命令名。 */
const PATH_BINARIES = {
	qoder: ["qodercli"],
	qodercn: ["qoderclicn"],
	opencode: ["opencode"],
	pi: ["pi"],
	codebuddy: ["codebuddy"],
	codex: ["codex"],
	claude: ["claude"],
};
function isExecutablePath(candidate) {
	try {
		if (platform === "win32") return existsSync(candidate);
		accessSync(candidate, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}
/** 在 PATH 中按命令名查找可执行文件(Windows 按 PATHEXT 补扩展名)。 */
function resolveFromPathNames(names) {
	const dirs = (process.env.PATH ?? "")
		.split(delimiter)
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);
	const extensions = platform === "win32"
		? (() => {
			const allowed = [".com", ".exe", ".bat", ".cmd"];
			const fromEnv = (process.env.PATHEXT ?? "").split(";").map((ext) => ext.trim().toLowerCase()).filter((ext) => allowed.includes(ext));
			return fromEnv.length > 0 ? fromEnv : [".exe", ".cmd", ".bat", ".com"];
		})()
		: [""];
	for (const dir of dirs) {
		for (const name of names) {
			const variants = platform !== "win32"
				? [name]
				: extensions.some((ext) => name.toLowerCase().endsWith(ext))
					? [name]
					: extensions.map((ext) => `${name}${ext}`);
			for (const variant of variants) {
				const candidate = join(dir, variant);
				if (isExecutablePath(candidate)) return candidate;
			}
		}
	}
	return undefined;
}
/** 设置页可添加的内置后端;是否启用由用户显式选择。 */
const BUILTIN_PROVIDERS = [
	{ name: "qoder", driver: "qoder-json" },
	{ name: "qodercn", driver: "qoder-json" },
	{ name: "opencode", driver: "opencode-json" },
	{ name: "pi", driver: "pi-json" },
	{ name: "codebuddy", driver: "codebuddy-json" },
	{ name: "codex", driver: "codex-json" },
	{ name: "claude", driver: "claude-json" },
];
/** 预设 persona 中每个内置后端的一句话说明。 */
const BACKEND_GUIDES = {
	qoder: "Qoder 国际版订阅额度,适合强推理与长任务",
	qodercn: "Qoder 国内版订阅额度,适合强推理与长任务",
	opencode: "OpenCode,优先使用免费的 *-free 模型,适合常规编码与批量工作",
	pi: "Pi 编码代理,适合需要工具链配合的实现任务",
	codebuddy: "腾讯 CodeBuddy Code,模型目录丰富,适合中文任务与常规编码",
	codex: "OpenAI Codex CLI 订阅,适合代码实现、重构与审查",
	claude: "Claude Code CLI,按本机 Claude 配置(如 Anthropic/DeepSeek 网关)运行,适合长上下文编码",
};

/** 委派工具名:默认 `subagent_<name>`,与官方 bundle(`subagent_codex`)对齐;可由 `toolName` 覆盖。 */
function toolNameOf(entry) {
	return typeof entry.toolName === "string" && entry.toolName !== "" ? entry.toolName : `subagent_${entry.name}`;
}
/** pi 的受管安装根目录。 */
function piInstallRoot() {
	return join(homedir(), ".pi", "agent", "install");
}
/**
* 直接解析 pi 的实际 CLI 入口,绕过 `pi-launcher.js`。
* 启动器的内部 spawnSync 没有 windowsHide,会让 Windows 11
* 为真正的 CLI 新开一个终端窗口。
*/
function resolvePiCli() {
	try {
		const installRoot = piInstallRoot();
		const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
		if (!version || version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/.test(version)) return undefined;
		const packageDir = join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
		const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
		const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
		if (!bin) return undefined;
		const cli = join(packageDir, bin);
		return existsSync(cli) ? cli : undefined;
	} catch {
		return undefined;
	}
}
/**
* Claude Code 没有模型目录命令,优先读取本机 settings/env
* 中实际映射的模型;没有自定义映射时才退回官方别名。
*/
function claudeModels() {
	let settings = {};
	try {
		settings = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8"));
	} catch {}
	const env = { ...process.env, ...(settings.env ?? {}) };
	const keys = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];
	const models = [...new Set(keys
		.map((key) => env[key])
		.filter((value) => typeof value === "string" && value.trim())
		.map((value) => value.trim()))];
	return models.length > 0 ? models : ["default", "fable", "opus", "sonnet", "haiku", "opusplan"];
}
/** 为 `{{subagent_backends}}` 提示词变量渲染当前启用的后端、调度模式和并发上限。 */
function backendGuide(providers, mode, runningOf) {
	if (providers.length === 0) return "(当前没有启用外部 CLI 后端,不要调用不存在的委派工具)";
	const header = mode === "balanced"
		? "调度模式: 平均分配(插件自动选择当前任务最少的后端,并遵守各自并发上限)"
		: "调度模式: 优先启动(插件从你调用的后端开始,按下列顺序自动转给下一个有空位的后端;全部满则等待)";
	const shared = "并发上限在所有 dsh 任务间共享";
	const lines = providers.map((entry) => {
		const limit = Math.max(1, Number(entry.maxConcurrency) || 2);
		const running = runningOf?.(entry.name) ?? 0;
		return `- ${toolNameOf(entry)}:${BACKEND_GUIDES[entry.name] ?? "外部 CLI 子代理,按需选用"} (并发上限 ${limit},当前运行 ${running})`;
	});
	return [header, shared, ...lines].join("\n");
}
/**
* 解析后端可执行文件:显式配置的路径优先;否则取
* 第一个存在的内置候选。既无内置条目又无显式路径的名称
* 属于配置错误,在启动时而不是加载时暴露。
* @param providerName - 后端注册名。
* @param explicit - 配置中的可执行文件路径(如有)。
* @returns 绝对路径;尚未安装时返回 `undefined`。
*/
function resolveBinary(providerName, explicit) {
	if (explicit) {
		if (/[\\/]/.test(explicit) || /^[A-Za-z]:/.test(explicit)) return explicit;
		return resolveFromPathNames([explicit]) ?? explicit;
	}
	if (providerName === "pi") {
		const cli = resolvePiCli();
		if (cli) return cli;
	}
	for (const candidate of KNOWN_BINARIES[providerName] ?? []) {
		try {
			// eslint-disable-next-line no-empty -- 探测路径读取失败时允许空 catch
			if (existsSync(candidate)) return candidate;
		} catch {}
	}
	return resolveFromPathNames(PATH_BINARIES[providerName] ?? [providerName]);
}
//#endregion

//#region 配置结构
const ProviderConfig = z.object({
	/** 注册名;内部 provider 标识。 */
	name: z.string().required(),
	/** 委派工具名;默认 `subagent_<name>`,可覆盖(改后需重新加载插件)。 */
	toolName: z.string(),
	/** 传输驱动:qoder-json | opencode-json | pi-json | codebuddy-json | codex-json | claude-json。 */
	driver: z.string().default("qoder-json"),
	/** CLI 绝对路径;省略则按内置名称自动探测。 */
	binary: z.string(),
	/** 无头运行的 CLI 权限模式;无法弹窗询问,故默认放行。 */
	permissionMode: z.string().default("bypass_permissions"),
	/** 强制指定模型 id;省略则使用 CLI 自己的默认值(如免费额度)。 */
	model: z.string(),
	/** 有序的模型回退链;非空时覆盖 `model`。 */
	models: z.array(z.string()).default([]),
	/** 整条回退链共用的总等待预算,单位秒。 */
	allowedWaitSeconds: z.number().min(1),
	/** 传给 CLI 的思考程度:auto|none|low|medium|high|xhigh|max|ultracode。 */
	reasoningEffort: z.string().default("auto"),
	/** 显式上下文窗口(正整数 token);省略则使用 CLI 默认值。 */
	contextWindow: z.number().min(1),
	/** 单次委派的墙钟上限(秒),可选。 */
	timeoutSeconds: z.number().min(1),
	/** CLI 连续无输出的秒数,达到后提醒父 agent;0 表示关闭。 */
	stallWarnSeconds: z.number().min(0),
	/** 原样追加的额外 CLI 参数(高级覆盖项)。 */
	extraArgs: z.array(z.string()).default([]),
	/** 同时最多执行几个该后端子代理;超出后排队。 */
	maxConcurrency: z.number().min(1).default(2),
	/** 每次运行结束后是否把它镜像成一个只读 DSH 历史会话(默认开启)。 */
	mirrorSessions: z.boolean(),
});
const Config = z.object({
	/** 调度模式:priority(按后端顺序优先启动)或 balanced(平均分配)。 */
	scheduleMode: z.string().default("priority").volatile(),
	/** `/sub_agent_status` 列出最近运行的数量(1-24)。 */
	statusListLimit: z.number().min(1).max(24).default(16).volatile(),
	providers: z
		.array(ProviderConfig)
		.default(BUILTIN_PROVIDERS.map(({ name, driver }) => ({ name, driver })))
		.volatile(),
});
//#endregion

/** 并发槽位跨 dsh 进程共享,不同任务/实例共用同一份上限。 */
const providerGate = new SharedProviderGate();

/**
* 按调度模式为任务选择实际执行后端:
* priority 从所选后端开始向后找第一个有空位的,全部满则等待;
* balanced 选择当前占用最少的后端,平手时按累计使用次数轮流。
*/
class ProviderScheduler {
	#uses = new Map();
	/** 当前排队者(按进入顺序),用于报告排队位置。 */
	#waiters = new Set();
	#waitSeq = 0;
	async acquire(specs, requested, mode, signal, onWait, isCancelled) {
		const pool = specs.filter((spec) => spec.binary && existsSync(spec.binary));
		if (pool.length === 0) throw new Error("no enabled provider has a usable CLI binary");
		const requestedAt = pool.findIndex((spec) => spec.name === requested);
		const waiter = ++this.#waitSeq;
		let waitingSince = 0;
		const queueInfo = () => {
			if (waitingSince === 0) waitingSince = Date.now();
			const ordered = [...this.#waiters].sort((a, b) => a - b);
			const position = ordered.indexOf(waiter) + 1;
			return { position: position > 0 ? position : 1, waitedSeconds: Math.max(0, Math.round((Date.now() - waitingSince) / 1000)) };
		};
		try {
			for (;;) {
				if (signal?.aborted || isCancelled?.()) throw new Error("cancelled");
				let ordered;
				if (mode === "balanced") {
					ordered = [...pool].sort((a, b) =>
						providerGate.active(a.name) - providerGate.active(b.name)
						|| (this.#uses.get(a.name) ?? 0) - (this.#uses.get(b.name) ?? 0)
						|| pool.indexOf(a) - pool.indexOf(b));
				} else {
					ordered = pool.slice(requestedAt >= 0 ? requestedAt : 0);
				}
				for (const spec of ordered) {
					const release = providerGate.tryAcquire(spec.name, spec.maxConcurrency);
					if (release) {
						this.#uses.set(spec.name, (this.#uses.get(spec.name) ?? 0) + 1);
						return { spec, release };
					}
				}
				this.#waiters.add(waiter);
				onWait?.(queueInfo());
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		} finally {
			this.#waiters.delete(waiter);
		}
	}
}
const providerScheduler = new ProviderScheduler();

//#region qoder-json 驱动
/**
* 外部后端的启动期能力:与官方 `NO_START_CAPABILITIES` 一致,只多声明
* `agentOptions`(按次指定模型/思考档),这样 `startActivation` 的
* 运行时校验才会放行带 `agentOptions` 的委派请求。
*/
const EXTERNAL_START_CAPABILITIES = Object.freeze({ ...NO_START_CAPABILITIES, agentOptions: true });

/**
* 面向使用 Claude 风格 `stream-json` 协议的 CLI
* (`qodercli`、`qoderclicn` 等)的一次性提供方:提示词经 stdin 送入,
* 转录事件从 stdout 读取,以 `result` 事件结束。不继承父上下文,
* 因此模型工具会使用“看不到当前对话”的措辞。
*/
class QoderJsonProvider {
	name;
	capabilities = EXTERNAL_START_CAPABILITIES;
	inheritsParentContext = false;
	#getSpec;
	#getAgent;
	#getSchedule;
	#mirror;

	constructor(name, getSpec, getAgent, getSchedule, mirror) {
		this.name = name;
		this.#getSpec = getSpec;
		this.#getAgent = getAgent;
		this.#getSchedule = getSchedule;
		this.#mirror = mirror;
	}

	async start(request) {
		assertUsableCwd(this.name, "cwd", request.cwd);
		const spec = this.#getSpec();
		if (!spec) {
			throw new Error(`${this.name}: provider is no longer present in the dsh-subagent config.`);
		}
		const prompt = promptText(request.prompt);
		const id = SessionId(randomUUID());
		const activity = activityLedger.begin({ id, provider: this.name, label: request.label ?? "", prompt: prompt.slice(0, 160), stallWarnSeconds: spec.stallWarnSeconds });
		// 排队中的委派此前只存在于内存账本,宿主重启即丢失,外部看板也看不到;
		// 这里立即落盘为 queued(spawn 时 run handle 会按相同 id 覆盖成 running),
		// 重启后 resumePersistedRuns 才能把它收成终态。
		upsertRunIndex({
			id,
			provider: this.name,
			driver: spec.driver,
			label: request.label ?? "",
			prompt: prompt.slice(0, 160),
			parentId: request.parent?.id ?? "",
			pid: null,
			queuedAt: Date.now(),
			startedAt: Date.now(),
			status: "queued",
			logPath: runLogPath(id),
		});
		let currentRun;
		let cancelled = false;
		let lastDiagnostic;
		const aborted = new Promise((resolve) => request.signal.addEventListener("abort", () => resolve("aborted"), { once: true }));
		const onAbort = () => {
			cancelled = true;
			void currentRun?.dispose();
		};

		stopHandles.set(id, () => {
			cancelled = true;
			void currentRun?.dispose();
		});

		const runChain = async (target) => {
			// 委派请求显式指定模型时只跑该模型,不回退到配置的 models 链;
			// 显式思考档同样覆盖配置值,未指定的字段沿用配置。
			const { spec: effective, chain } = delegationChain(target, request.agentOptions);
			const deadline = Date.now() + effective.allowedWaitSeconds * 1000;
			const tried = [];
			for (const model of chain) {
				if (cancelled) throw new Error("cancelled");
				const label = model ?? "(CLI 默认)";
				activity.record("model", `正在尝试模型 ${label}`);
				const driver = DRIVERS[effective.driver];
				const spawnSpec = spawnCommand(effective.driver, effective);
				const run = new QoderJsonRun({
					id,
					activity,
					parentAgent: this.#getAgent?.(request.parent?.id),
					stallWarnSeconds: effective.stallWarnSeconds,
					warnAfterFirstEvent: true,
					driver,
					driverName: effective.driver,
					provider: effective.name,
					label: request.label ?? "",
					promptSummary: prompt.slice(0, 160),
					parentId: request.parent?.id,
					command: spawnSpec.command,
					args: [...spawnSpec.prefix, ...driver.buildArgs(effective, model)],
					env: spawnSpec.env,
					cwd: request.cwd,
					prompt,
					signal: request.signal,
					timeoutMs: effective.timeoutSeconds ? effective.timeoutSeconds * 1000 : 0,
				});
				currentRun = run;
				const remaining = Math.max(0, deadline - Date.now());
				const waitMs = target.stallWarnSeconds > 0 ? Math.min(target.stallWarnSeconds * 1000, remaining) : remaining;
				const first = await Promise.race([
					run.firstEvent.then(() => "ready"),
					new Promise((resolve) => setTimeout(() => resolve("timeout"), waitMs)),
					aborted,
				]);
				if (first === "aborted" || cancelled) {
					await run.dispose();
					throw new Error("cancelled");
				}
				if (first === "ready") {
					const result = await run.handle().result;
					await run.dispose();
					if (result.stopReason === "completed") return result;
					if (cancelled) throw new Error("cancelled");
					tried.push(`${label}: ${result.stopReason}${result.diagnostic ? ` — ${result.diagnostic.slice(0, 160)}` : ""}`);
					activity.record("error", `${label} 失败(${result.stopReason}),尝试下一个模型`);
					if (Date.now() >= deadline) break;
					continue;
				}
				tried.push(`${label}: ${Math.round(waitMs / 1000)} 秒无输出`);
				activity.record("error", `${label} ${Math.round(waitMs / 1000)} 秒无输出,切换下一个模型`);
				await run.dispose();
				if (Date.now() >= deadline) break;
			}
			lastDiagnostic = `所有模型均失败或超过允许等待时间(${effective.allowedWaitSeconds}s)。尝试记录:\n${tried.join("\n")}`;
			activity.record("error", lastDiagnostic);
			throw new Error(lastDiagnostic);
		};

		const attempt = async () => {
			const schedule = this.#getSchedule?.() ?? { specs: [spec], mode: "priority" };
			let waiting = false;
			const selected = await providerScheduler.acquire(
				schedule.specs,
				this.name,
				schedule.mode,
				request.signal,
				(queue) => {
					// 队列位置与已等待时间始终可查;首次等待额外记一条事件。
					activity.queue = queue;
					if (waiting) return;
					waiting = true;
					activity.record("queue", `所有可用后端均已达到并发上限(含其他 dsh 任务),排队第 ${queue.position} 位,已等 ${queue.waitedSeconds}s`);
				},
				() => cancelled,
			);
			const target = selected.spec;
			activity.provider(target.name);
			activity.queue = null;
			activity.record("queue", target.name === this.name
				? `使用 ${target.name}(并发上限 ${target.maxConcurrency ?? 2})`
				: `已从 ${this.name} 转给 ${target.name}(并发上限 ${target.maxConcurrency ?? 2})`);
			try {
				return await runChain(target);
			} finally {
				selected.release();
			}
		};

		const result = settleRunResult({
			attempt,
			collectOutput: () => [],
			collectDiagnostic: () => lastDiagnostic,
			cancelled: () => cancelled,
			signal: request.signal,
			onAbort,
		});
		const handle = subprocessRunHandle({
			id,
			result,
			signal: request.signal,
			onAbort,
			requestCancel: () => {
				cancelled = true;
				void currentRun?.dispose();
			},
			teardown: async () => {
				await currentRun?.dispose();
			},
		});
		const settleQueuedIndex = () => {
			stopHandles.delete(id);
			// 在拿到槽位前就结束的委派(排队期间被取消、spawn 失败等)从未
			// 把磁盘记录覆盖成 running;这里兜底收成终态,避免索引停在 queued。
			if (readRunIndex().find((run) => run?.id === id)?.status === "queued") {
				upsertRunIndex({ id, status: "error", endedAt: Date.now(), pid: null, notified: true });
			}
		};
		const mirrorEnabled = spec.mirrorSessions !== false;
		void Promise.resolve(handle.result).then(
			(result) => {
				settleQueuedIndex();
				if (!mirrorEnabled || typeof this.#mirror !== "function") return;
				void this.#mirror({
					runId: id,
					provider: this.name,
					model: spec.models.length > 0 ? spec.models[0] : undefined,
					prompt,
					label: request.label ?? "",
					cwd: request.cwd,
					parentId: request.parent?.id ?? null,
					logPath: runLogPath(id),
					stopReason: typeof result?.stopReason === "string" ? result.stopReason : "error",
				}).then((mirrorSessionId) => {
					if (typeof mirrorSessionId === "string" && mirrorSessionId !== "") {
						upsertRunIndex({ id, mirrorSessionId });
					}
				}).catch(() => {});
			},
			settleQueuedIndex,
		);
		return handle;
	}
}

/**
* 每个 CLI 的传输驱动。驱动负责构造 argv、把原始
* JSON 事件追踪到共享运行状态,并列出可用模型 id。完成信号是
* CLI 的 `result` 事件(qoder)或进程以 0 退出(opencode/pi)。
*/
const DRIVERS = {
	"qoder-json": {
		buildArgs(spec, model) {
			const args = ["-p", "--input-format", "text", "--output-format", "stream-json", "--permission-mode", spec.permissionMode];
			if (model) args.push("--model", model);
			if (spec.reasoningEffort && spec.reasoningEffort !== "auto") args.push("--reasoning-effort", spec.reasoningEffort);
			if (spec.contextWindow) args.push("--context-window", String(spec.contextWindow));
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			sink.session(event.session_id);
			if (event.type === "result") {
				sink.credits({ total: typeof event.total_credits === "number" ? event.total_credits : 0, billable: sink.billable(), model: sink.modelName() });
				sink.result(typeof event.result === "string" ? event.result : "", event.is_error === true);
				return;
			}
			if (event.type === "assistant" && event.message?.usage) {
				const usage = event.message.usage;
				sink.usage({ billable: usage.billable, model: event.message.model });
			}
			if ((event.type === "assistant" || event.type === "user") && event.message?.content) {
				for (const block of event.message.content) {
					if (block.type === "text" && block.text) sink.text(block.text, event.type === "assistant");
					else if (block.type === "thinking" && block.thinking) sink.record("think", block.thinking);
					else if (block.type === "tool_use") sink.tool(block.name, block.input);
				}
			}
		},
		modelArgs: () => ["--list-models"],
		parseModels: splitModelLines,
		usesResultEvent: true,
	},
	"codebuddy-json": {
		buildArgs(spec, model) {
			const modes = { bypass_permissions: "bypassPermissions", accept_edits: "acceptEdits", dont_ask: "dontAsk", auto: "auto", default: "default", plan: "plan" };
			const args = ["-p", "--input-format", "text", "--output-format", "stream-json", "--permission-mode", modes[spec.permissionMode] ?? "bypassPermissions"];
			if (model) args.push("--model", model);
			if (spec.reasoningEffort && spec.reasoningEffort !== "auto") args.push("--effort", spec.reasoningEffort);
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			sink.session(event.session_id);
			if (event.type === "result") {
				if (typeof event.total_credits === "number") {
					sink.credits({ total: event.total_credits, billable: sink.billable(), model: sink.modelName() });
				} else if (typeof event.total_cost_usd === "number" && event.total_cost_usd > 0) {
					sink.cost(event.total_cost_usd);
				}
				sink.result(typeof event.result === "string" ? event.result : "", event.is_error === true);
				return;
			}
			if (event.type === "assistant" && event.message?.usage) {
				sink.usage({ billable: event.message.usage.billable, model: event.message.model });
			}
			if (event.type === "assistant" && event.message?.content) {
				for (const block of event.message.content) {
					if (block.type === "text" && block.text) sink.text(block.text, true);
					else if (block.type === "thinking" && block.thinking) sink.record("think", block.thinking);
					else if (block.type === "tool_use") sink.tool(block.name, block.input);
				}
			}
		},
		modelArgs: () => ["--help"],
		rates: codebuddyRates,
		parseModels: (out) => {
			const match = /Currently supported:\s*\(([^)]+)\)/.exec(out);
			return match ? match[1].split(",").map((model) => model.trim()).filter(Boolean) : [];
		},
		usesResultEvent: true,
	},
	"claude-json": {
		buildArgs(spec, model) {
			const modes = { accept_edits: "acceptEdits", auto: "auto", dont_ask: "dontAsk", plan: "plan", bypass_permissions: "bypassPermissions" };
			const args = ["-p", "--input-format", "text", "--output-format", "stream-json", "--verbose"];
			if (modes[spec.permissionMode]) args.push("--permission-mode", modes[spec.permissionMode]);
			if (model) args.push("--model", model);
			const effort = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultracode: "max" }[spec.reasoningEffort];
			if (effort) args.push("--effort", effort);
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			sink.session(event.session_id);
			if (event.type === "system" && event.subtype === "init") {
				if (event.model) sink.usage({ model: event.model });
				return;
			}
			if (event.type === "result") {
				if (typeof event.total_cost_usd === "number" && event.total_cost_usd > 0) sink.cost(event.total_cost_usd);
				const models = event.modelUsage ? Object.keys(event.modelUsage) : [];
				if (models.length > 0) sink.usage({ model: models[0] });
				sink.result(typeof event.result === "string" ? event.result : "", event.is_error === true);
				return;
			}
			if (event.type === "assistant" && event.message?.content) {
				if (event.message.model) sink.usage({ model: event.message.model });
				for (const block of event.message.content) {
					if (block.type === "text" && block.text) sink.text(block.text, true);
					else if (block.type === "thinking" && block.thinking) sink.record("think", block.thinking);
					else if (block.type === "tool_use") sink.tool(block.name, block.input);
				}
			}
		},
		models: claudeModels,
		usesResultEvent: true,
	},
	"codex-json": {
		buildArgs(spec, model) {
			const sandbox = { accept_edits: ["--approve-for-me"], auto: ["-s", "workspace-write"], dont_ask: ["-s", "workspace-write"], default: ["-s", "read-only"], plan: ["-s", "read-only"] };
			const access = spec.permissionMode === "bypass_permissions"
				? ["--dangerously-bypass-approvals-and-sandbox"]
				: sandbox[spec.permissionMode] ?? ["-s", "workspace-write"];
			const args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", ...access];
			if (model) args.push("--model", model);
			const effort = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultracode: "ultra" }[spec.reasoningEffort];
			if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
			if (spec.contextWindow) args.push("-c", `model_context_window=${spec.contextWindow}`);
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			if (event.type === "thread.started") {
				sink.session(event.thread_id);
				return;
			}
			if (event.type === "item.started") {
				const item = event.item ?? {};
				if (item.type === "command_execution") sink.tool("shell", { command: item.command ?? "" });
				else if (item.type === "mcp_tool_call") sink.tool(`${item.server ?? "mcp"}.${item.tool ?? "tool"}`, item.arguments);
				else if (item.type === "web_search") sink.tool("web_search", { pattern: item.query ?? "" });
				return;
			}
			if (event.type === "item.completed") {
				const item = event.item ?? {};
				if (item.type === "agent_message" && item.text) sink.text(item.text, true);
				else if (item.type === "reasoning" && item.text) sink.record("think", item.text);
				else if (item.type === "command_execution") {
					const output = String(item.aggregated_output ?? "").trim();
					sink.record("tool", `exit ${item.exit_code ?? "?"}${output ? `: ${output.slice(0, 500)}` : ""}`);
				} else if (item.type === "file_change") {
					const files = (item.changes ?? []).map((change) => change.path).filter(Boolean).join(", ");
					if (files) sink.record("tool", `file_change ${files}`);
				} else if (item.type === "todo_list") {
					const todos = (item.items ?? []).map((todo) => `${todo.completed ? "✔" : "·"} ${todo.text ?? ""}`).join("\n");
					if (todos) sink.record("todo", todos);
				} else if (item.type === "error" && item.message) {
					sink.record("error", item.message);
				}
				return;
			}
			if (event.type === "turn.completed") {
				const usage = event.usage;
				if (usage) sink.record("usage", `in ${usage.input_tokens ?? 0} / out ${usage.output_tokens ?? 0} tokens`);
				sink.result("", false);
				return;
			}
			if (event.type === "turn.failed") {
				sink.result(event.error?.message ?? event.message ?? "codex turn failed", true);
				return;
			}
			if (event.type === "error" && event.message) sink.record("error", event.message);
		},
		modelArgs: () => ["debug", "models"],
		parseModels: (out) => {
			try {
				const catalog = JSON.parse(out);
				return (catalog.models ?? []).filter((model) => model.visibility === "list").map((model) => model.slug).filter(Boolean);
			} catch {
				return [];
			}
		},
		usesResultEvent: true,
	},
	"opencode-json": {
		buildArgs(spec, model) {
			const args = ["run", "--standalone", "--auto", "--format", "json"];
			if (model) args.push("--model", model);
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			sink.session(event.sessionID);
			const part = event.part ?? {};
			if (event.type === "text" && part.text) sink.text(part.text, true);
			else if (event.type === "reasoning" && part.text) sink.record("think", part.text);
			else if (event.type === "tool_use") sink.tool(part.tool ?? part.name ?? "tool", part.state?.input ?? part.input ?? part.args);
			else if (event.type === "error") sink.record("error", part.message ?? part.error ?? JSON.stringify(part).slice(0, 300));
			else if (event.type === "step_finish" && part.cost) sink.cost(part.cost);
		},
		modelArgs: () => ["models"],
		parseModels: (out) => out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/\s/.test(line)),
		usesResultEvent: false,
	},
	"pi-json": {
		buildArgs(spec, model) {
			const args = ["-p", "--mode", "json"];
			if (model) args.push("--model", model);
			if (spec.reasoningEffort && spec.reasoningEffort !== "auto") args.push("--thinking", spec.reasoningEffort);
			args.push(...(spec.extraArgs ?? []));
			return args;
		},
		consume(event, sink) {
			sink.session(event.id);
			if (event.type === "message_end" && event.message?.role === "assistant") {
				const message = event.message;
				for (const block of message.content ?? []) {
					if (block.type === "text" && block.text) sink.text(block.text, true);
					else if (block.type === "thinking" && block.thinking) sink.record("think", block.thinking);
					else if (block.type === "toolCall") sink.tool(block.name, block.arguments);
				}
				if (typeof message.usage?.cost?.total === "number" && message.usage.cost.total > 0) sink.cost(message.usage.cost.total);
			} else if (event.type === "tool_execution_start") {
				sink.tool(event.toolName, event.args);
			} else if (event.type === "agent_settled") {
				sink.result("", event.aborted === true);
			}
		},
		modelArgs: () => ["--list-models"],
		parseModels: (out) => out.split(/\r?\n/).slice(1).map((line) => line.trim().split(/\s+/)).filter((cells) => cells.length >= 2).map((cells) => `${cells[0]}/${cells[1]}`),
		usesResultEvent: false,
	},
};

/** 解析某个驱动的启动命令(pi/codebuddy 通过 node 启动;.cmd 通过 cmd.exe)。 */
function spawnCommand(driverName, spec) {
	if (spec.binary && /\.(cmd|bat)$/i.test(spec.binary)) {
		return { command: process.env.ComSpec || "cmd.exe", prefix: ["/c", spec.binary] };
	}
	if (driverName === "pi-json" && spec.binary && spec.binary.endsWith(".js")) {
		if (/[\\/]pi-launcher\.js$/i.test(spec.binary)) return { command: process.execPath, prefix: [spec.binary] };
		return {
			command: process.execPath,
			prefix: [spec.binary],
			env: { PI_MANAGED_INSTALL_ROOT: piInstallRoot() },
		};
	}
	if (driverName === "pi-json" && spec.binary) {
		const launcher = spec.binary.replace(/([\\/])pi$/, "$1pi-launcher.js");
		if (launcher !== spec.binary) return { command: process.execPath, prefix: [launcher] };
	}
	if (driverName === "codebuddy-json" && spec.binary && !/\.exe$/i.test(spec.binary)) {
		return { command: process.execPath, prefix: [spec.binary] };
	}
	return { command: spec.binary, prefix: [] };
}

/** 按 Windows 命令行规则给单个参数加引号。 */
function quoteWindowsArg(arg) {
	if (!arg) return '""';
	if (!/[\s"]/u.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 把请求提示词中的文本块拼接成单条 stdin 内容。 */
function promptText(blocks) {
	return blocks
		.map((block) => (block && block.type === "text" ? block.text : ""))
		.filter(Boolean)
		.join("\n");
}

//#region 活动账本(聊天工具行的实时进度)
const MAX_EVENTS = 200;
const MAX_EVENT_TEXT = 1500;

/**
* 有界的近期子运行内存账本,记录解析后的 CLI 事件。
* 浏览器工具视图按运行 id 轮询(该 uuid 由 `start()` 生成,
* 委派工具会在 `started subagent <id>` 中回显),`sub_agent_status`
* 工具则把它提供给父 agent,让委派出去的子代理读起来像
* 本地子任务:实时状态、可展开的转录和可查询的进度日志。
*/
class ActivityLedger {
	runs = [];
	begin(meta) {
		const entry = { ...meta, sessionId: null, startedAt: Date.now(), endedAt: null, status: "running", events: [] };
		this.runs.unshift(entry);
		if (this.runs.length > MAX_RUNS) this.runs.length = MAX_RUNS;
		return {
			record(kind, text) {
				if (entry.events.length >= MAX_EVENTS) entry.events.shift();
				entry.events.push({ t: Date.now(), kind, text: String(text ?? "").slice(0, MAX_EVENT_TEXT) });
			},
			meta(key, value) {
				if (value != null && entry[key] == null) entry[key] = value;
			},
			provider(name) {
				if (name) entry.provider = name;
			},
			finish(status, summary) {
				if (entry.status !== "running") return;
				entry.status = status;
				entry.endedAt = Date.now();
				if (summary) this.record("result", summary);
			},
			snapshot() {
				return { status: entry.status, sessionId: entry.sessionId, credits: entry.credits, costUsd: entry.costUsd, startedAt: entry.startedAt };
			},
		};
	}
	view(id) {
		const run = this.runs.find((candidate) => candidate.id === id);
		if (!run) return null;
		return { ...run, eventCount: run.events.length, events: run.events.slice() };
	}
	recent(limit) {
		return this.runs.slice(0, limit).map((run) => ({ ...run, eventCount: run.events.length, events: run.events.slice(-12) }));
	}
	/** 接管一条持久化运行(同 id 会替换内存中的副本)。 */
	adopt(meta) {
		const entry = { events: [], sessionId: null, endedAt: null, ...meta };
		const at = this.runs.findIndex((run) => run.id === entry.id);
		if (at >= 0) this.runs.splice(at, 1);
		this.runs.push(entry);
		this.runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
		if (this.runs.length > MAX_RUNS) this.runs.length = MAX_RUNS;
		return entry;
	}
}
const activityLedger = new ActivityLedger();
//#endregion

//#region 持久化(崩溃后可恢复的运行)
const HIDDEN_RUNNER = fileURLToPath(new URL("./hidden-runner.cjs", import.meta.url));

function runPromptPath(id) {
	return join(RUNS_DIR, `${id}.prompt.txt`);
}
function runConfigPath(id) {
	return join(RUNS_DIR, `${id}.hide.json`);
}
function runRunnerErrPath(id) {
	return join(RUNS_DIR, `${id}.runner.err.log`);
}
function cleanupRunFiles(id) {
	try { rmSync(runPromptPath(id), { force: true }); } catch {}
	try { rmSync(runConfigPath(id), { force: true }); } catch {}
}

function runLogPath(id) {
	return join(RUNS_DIR, `${id}.jsonl`);
}
function runErrPath(id) {
	return join(RUNS_DIR, `${id}.err.log`);
}
/** 读取文件自 `offset` 起新增的字节;返回文本和新偏移量。 */
function readAppended(path, offset) {
	let fd;
	try {
		fd = openSync(path, "r");
	} catch {
		return { text: "", offset };
	}
	try {
		const size = fstatSync(fd).size;
		if (size <= offset) return { text: "", offset };
		const buffer = Buffer.alloc(size - offset);
		readSync(fd, buffer, 0, buffer.length, offset);
		return { text: buffer.toString("utf8"), offset: size };
	} catch {
		return { text: "", offset };
	} finally {
		closeSync(fd);
	}
}
/** 文件末尾若干字节,用于诊断。 */
function readTail(path, max = 4096) {
	try {
		const text = readFileSync(path, "utf8");
		return text.slice(-max);
	} catch {
		return "";
	}
}
function pidAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 把一条运行的持久化日志折叠进账本条目;返回新的字节偏移量。 */
function foldRunLog(meta, entry, offset, final = false) {
	const driver = DRIVERS[meta.driver];
	if (!driver) return offset;
	const { text, offset: next } = readAppended(meta.logPath ?? runLogPath(meta.id), offset);
	if (!text) return next;
	const lastNewline = text.lastIndexOf("\n");
	if (lastNewline < 0 && !final) return offset;
	const complete = lastNewline >= 0 ? text.slice(0, final ? text.length : lastNewline) : text;
	const consumed = final ? next : offset + Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8");
	const sink = {
		record: (kind, value) => {
			entry.events.push({ t: Date.now(), kind, text: String(value ?? "").slice(0, MAX_EVENT_TEXT) });
			if (entry.events.length > MAX_EVENTS) entry.events.shift();
		},
		text: (value) => sink.record("text", value),
		tool: (name, input) => {
			const detail = typeof input?.command === "string" ? input.command : input?.file_path ?? input?.path ?? input?.pattern ?? "";
			sink.record("tool", `${name ?? "tool"} ${detail}`.trim());
		},
		session: (sessionId) => {
			if (sessionId && entry.sessionId == null) entry.sessionId = sessionId;
		},
		usage: (usage) => {
			if (typeof usage?.billable === "boolean") entry.billable = usage.billable;
			if (typeof usage?.model === "string") entry.model = usage.model;
		},
		billable: () => entry.billable,
		modelName: () => entry.model,
		credits: (credits) => {
			entry.credits = credits;
		},
		cost: (usd) => {
			entry.costUsd = usd;
		},
		result: (value, isError) => {
			entry.status = isError ? "error" : "completed";
			entry.endedAt = Date.now();
			if (value) sink.record("result", value);
		},
	};
	let buffer = "";
	for (const line of complete.split("\n")) {
		buffer = line.trim();
		if (!buffer) continue;
		try {
			driver.consume(JSON.parse(buffer), sink);
		} catch {}
	}
	return consumed;
}

/** 为主机停机或重启期间完成的运行生成提示文本。 */
function lateNoticeText(meta, entry) {
	const closing = [...entry.events].reverse().find((event) => event.kind === "result")?.text ?? "";
	const body = closing ? `
结果:
${closing.slice(0, 1500)}` : "";
	return `后台子代理 ${meta.provider} 已结束(dsh 重启前发起,CLI 未中断,状态:${entry.status})。运行 id: ${meta.id}。${body}
调用 sub_agent_status 可查看完整过程。`;
}

/**
* 重新接管上一个宿主进程持久化的运行:重建转录,
* 继续跟踪仍在运行的运行(其 CLI 在崩溃中存活),并在父 agent
* 恢复在线后补发完成通知。
*/
function resumePersistedRuns(ctx) {
	const getAgent = (id) => ctx.get("agents")?.get?.(id);
	const index = readRunIndex();
	for (const meta of index) {
		if (!meta?.id) continue;
		const plan = planResumedRun(meta);
		if (plan === "fail-queued") {
			// 排队中的委派只存在于旧宿主进程的调度循环里,没有对应进程;
			// 宿主重启后它永远拿不到槽位,直接记失败。它从未真正开始,
			// 不补发完成通知(notified 置位,避免每次重启重复收尾)。
			const endedAt = Date.now();
			activityLedger.adopt({ ...meta, status: "error", endedAt, pid: null, notified: true });
			cleanupRunFiles(meta.id);
			upsertRunIndex({ id: meta.id, status: "error", endedAt, pid: null, notified: true });
			continue;
		}
		// 只有宿主停机期间仍在跑的运行才需要补发完成通知;索引里已是终态的
		// 运行,其交付在旧进程里已经发生过(或旧版本重复补发过),静默标记即可。
		const entry = activityLedger.adopt(meta);
		let offset = foldRunLog(meta, entry, 0);
		if (entry.status === "running" && !pidAlive(meta.pid)) {
			// CLI 可能在宿主停机期间已经完成:先折叠日志尾部,
			// 只有仍未收敛的运行才判定为失败。
			offset = foldRunLog(meta, entry, offset, true);
			if (entry.status === "running") {
				entry.status = "error";
				entry.endedAt = Date.now();
			}
			upsertRunIndex({ id: meta.id, status: entry.status, endedAt: entry.endedAt ?? Date.now(), pid: null });
		}
		if (entry.status !== "running") {
			cleanupRunFiles(meta.id);
			upsertRunIndex({ id: meta.id, status: entry.status, endedAt: entry.endedAt ?? Date.now(), sessionId: entry.sessionId, credits: entry.credits, costUsd: entry.costUsd, pid: null });
			if (!meta.notified) {
				if (plan === "silent-mark") {
					upsertRunIndex({ id: meta.id, notified: true });
				} else {
					const agent = getAgent(meta.parentId);
					if (agent && typeof agent.followup === "function") {
						try {
							agent.followup(createUserMessage({
								content: [{ type: "text", text: lateNoticeText(meta, entry) }],
								source: { kind: "subagent-settled", form: "notice", summary: boundContextSummary(`重启前发起的子代理已结束`), senderSessionId: meta.id },
							}));
							upsertRunIndex({ id: meta.id, notified: true });
						} catch {}
					}
				}
			}
			continue;
		}
		const releaseSlot = providerGate.reserve(meta.provider ?? "unknown");
		ctx.effect(() => {
			let deadTicks = 0;
			const timer = setInterval(() => {
				offset = foldRunLog(meta, entry, offset);
				if (entry.status === "running" && !pidAlive(meta.pid)) {
					deadTicks += 1;
					if (deadTicks >= 20) {
						offset = foldRunLog(meta, entry, offset, true);
						if (entry.status === "running") {
							entry.status = "error";
							entry.endedAt = Date.now();
						}
					}
				} else if (entry.status === "running") {
					deadTicks = 0;
				}
				if (entry.status === "running") return;
				clearInterval(timer);
				releaseSlot();
				cleanupRunFiles(meta.id);
				upsertRunIndex({ id: meta.id, status: entry.status, endedAt: entry.endedAt, sessionId: entry.sessionId, credits: entry.credits, costUsd: entry.costUsd, pid: null });
				const agent = getAgent(meta.parentId);
				if (agent && typeof agent.followup === "function") {
					try {
						agent.followup(createUserMessage({
							content: [{ type: "text", text: lateNoticeText(meta, entry) }],
							source: { kind: "subagent-settled", form: "notice", summary: boundContextSummary(`重启前发起的子代理已结束`), senderSessionId: meta.id },
						}));
						upsertRunIndex({ id: meta.id, notified: true });
					} catch {}
				}
			}, 500);
			return () => {
				clearInterval(timer);
				releaseSlot();
			};
		});
	}
}
//#endregion

/**
* 拥有一个已启动的 CLI 子进程及其生命周期:按行缓冲解析 stdout、
* 取消/超时清理,以及结果收敛。与提供方分离,
* 保证多次启动彼此独立。
*/
class QoderJsonRun {
	#child;
	#signal;
	#timeoutMs;
	#stdoutBuf = "";
	#assistantText = [];
	#resultEvent;
	#spawnError;
	#exitInfo;
	#timedOut = false;
	#cancelled = false;
	#settledText = "";
	#timeoutTimer;
	#onAbort;
	#id;
	#activity;
	#credits = { total: undefined, billable: undefined, model: undefined };
	#parentAgent;
	#stallWarnSeconds;
	#lastEventAt;
	#stallWarned = false;
	#stallTimer;
	#warnAfterFirstEvent;
	#gotFirstEvent = false;
	#firstEventResolve;
	#firstEventPromise;
	#driver;
	#costUsd;
	#logPath;
	#errPath;
	#logOffset = 0;
	#tailTimer;
	#promptPath;
	#configPath;
	#runnerErrPath;
	#meta;

	constructor(opts) {
		this.#id = opts.id;
		this.#activity = opts.activity;
		this.#driver = opts.driver;
		this.#parentAgent = opts.parentAgent;
		this.#stallWarnSeconds = opts.stallWarnSeconds ?? 0;
		this.#warnAfterFirstEvent = opts.warnAfterFirstEvent === true;
		this.#firstEventPromise = new Promise((resolve) => {
			this.#firstEventResolve = resolve;
		});
		this.#lastEventAt = Date.now();
		this.#signal = opts.signal;
		this.#timeoutMs = opts.timeoutMs;
		// 输出持久化:子进程直接写文件并以 detached 方式运行,
		// 因此 dsh 崩溃既不会中断其 stdout,也不会丢失转录;宿主
		// 跟踪日志,并在重启后继续跟踪。
		ensureRunsDir();
		this.#logPath = runLogPath(this.#id);
		this.#errPath = runErrPath(this.#id);
		const useHiddenRunner = platform === "win32" && existsSync(HIDDEN_RUNNER);
		if (useHiddenRunner) {
			// Windows 下经隐藏控制台包装启动:detached 保证崩溃后存活,
			// 隐藏控制台避免 CLI 的 shell 子进程闪出黑框。
			this.#promptPath = runPromptPath(this.#id);
			this.#configPath = runConfigPath(this.#id);
			this.#runnerErrPath = runRunnerErrPath(this.#id);
			writeFileSync(this.#promptPath, opts.prompt);
			writeFileSync(this.#configPath, JSON.stringify({
				File: opts.command,
				Arguments: opts.args.map(quoteWindowsArg).join(" "),
				Stdin: this.#promptPath,
				Stdout: this.#logPath,
				Stderr: this.#errPath,
				Env: opts.env ?? {},
			}));
			this.#child = spawn(process.execPath, [HIDDEN_RUNNER, this.#configPath, this.#runnerErrPath], {
				cwd: opts.cwd,
				stdio: "ignore",
				windowsHide: true,
				detached: true,
			});
		} else {
			const outFd = openSync(this.#logPath, "a");
			const errFd = openSync(this.#errPath, "a");
			try {
				this.#child = spawn(opts.command, opts.args, {
					cwd: opts.cwd,
					stdio: ["pipe", outFd, errFd],
					windowsHide: true,
					detached: true,
					...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
				});
			} finally {
				closeSync(outFd);
				closeSync(errFd);
			}
			this.#child.stdin.on("error", () => {});
			this.#child.stdin.write(opts.prompt);
			this.#child.stdin.end();
		}
		this.#child.unref();
		this.#meta = {
			id: this.#id,
			provider: opts.provider ?? "",
			driver: opts.driverName ?? "",
			label: opts.label ?? "",
			prompt: opts.promptSummary ?? "",
			parentId: opts.parentId ?? "",
			pid: this.#child.pid ?? null,
			startedAt: Date.now(),
			status: "running",
			logPath: this.#logPath,
		};
		upsertRunIndex(this.#meta);
		this.#tailTimer = setInterval(() => this.#drainLog(), 250);
		this.#child.on("error", (error) => {
			this.#spawnError = error;
			this.#activity?.finish("error", `spawn failed: ${error?.message ?? error}`);
		});
		this.#child.on("close", (code, signal) => {
			this.#exitInfo = { code, signal };
			this.#drainLog(true);
			clearInterval(this.#stallTimer);
			if (code !== 0 && !this.#resultEvent) this.#activity?.finish("error", `CLI exited with code ${code}`);
			this.#persistFinish();
		});
		if (this.#stallWarnSeconds > 0) {
			this.#stallTimer = setInterval(() => this.#checkStall(), Math.min(15000, Math.max(2000, this.#stallWarnSeconds * 500)));
		}
		if (this.#timeoutMs > 0) {
			this.#timeoutTimer = setTimeout(() => {
				this.#timedOut = true;
				this.#activity?.record("error", `timed out after ${this.#timeoutMs / 1000}s`);
				this.#killTree();
			}, this.#timeoutMs);
		}
		this.#onAbort = () => {
			this.#cancelled = true;
			this.#activity?.finish("aborted");
			this.#killTree();
		};
		this.#signal.addEventListener("abort", this.#onAbort, { once: true });
	}

	/**
	* 停止本次尝试并等待进程退出。幂等;供
	* 回退链清理从未发布句柄的尝试。
	*/
	async dispose() {
		this.#cancelled = true;
		if (this.#timeoutTimer) clearTimeout(this.#timeoutTimer);
		clearInterval(this.#stallTimer);
		clearInterval(this.#tailTimer);
		this.#signal.removeEventListener("abort", this.#onAbort);
		this.#killTree();
		await this.#waitForExit();
	}

	/**
	* 在解析到第一个 CLI 事件时完成,让模型回退链
	* 无需读取转录就能区分排队/卡住的模型与已接受的模型。
	*/
	get firstEvent() {
		return this.#firstEventPromise;
	}

	handle() {
		const result = settleRunResult({
			attempt: () => this.#attempt(),
			collectOutput: () => this.#collectOutput(),
			collectDiagnostic: () => this.#collectDiagnostic(),
			cancelled: () => this.#cancelled,
			signal: this.#signal,
			onAbort: this.#onAbort,
		});
		return subprocessRunHandle({
			id: this.#id,
			result,
			signal: this.#signal,
			onAbort: this.#onAbort,
			requestCancel: () => {
				this.#cancelled = true;
				this.#activity?.finish("aborted");
				this.#killTree();
			},
			teardown: () => this.#waitForExit(),
		});
	}

	/** 读取新追加的日志字节,把完整的 JSON 行折叠进状态。 */
	#drainLog(final = false) {
		const { text, offset } = readAppended(this.#logPath, this.#logOffset);
		if (!text) return;
		this.#logOffset = offset;
		this.#stdoutBuf += text;
		let newline;
		while ((newline = this.#stdoutBuf.indexOf("\n")) >= 0) {
			const line = this.#stdoutBuf.slice(0, newline).trim();
			this.#stdoutBuf = this.#stdoutBuf.slice(newline + 1);
			if (line) this.#consumeEvent(line);
		}
		if (final && this.#stdoutBuf.trim()) {
			const line = this.#stdoutBuf.trim();
			this.#stdoutBuf = "";
			this.#consumeEvent(line);
		}
	}

	/** 持久化本次运行的终态。 */
	#persistFinish() {
		clearInterval(this.#tailTimer);
		cleanupRunFiles(this.#id);
		const state = this.#activity?.snapshot?.() ?? {};
		let status = state.status ?? "completed";
		// 进程已退出但活动账本尚未收敛时在这里补终态,
		// 避免无 result 事件的驱动把索引永久留在 running。
		if (status === "running") {
			if (this.#driver.usesResultEvent) status = "error";
			else if (!this.#timedOut && this.#exitInfo?.code === 0) {
				this.#activity?.finish("completed", this.#assistantText.at(-1) || undefined);
				status = "completed";
			} else {
				status = "error";
			}
		}
		upsertRunIndex({
			id: this.#id,
			status,
			endedAt: Date.now(),
			sessionId: state.sessionId ?? null,
			credits: state.credits ?? null,
			costUsd: this.#costUsd ?? null,
			pid: null,
			// 进程内结束的运行由 dsh 子代理运行时把结果交付给父会话;
			// 标记后,插件重载/重启时的接管流程不再补发“重启前发起”的旧通知。
			notified: true,
		});
	}

	#consumeEvent(line) {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		this.#lastEventAt = Date.now();
		this.#stallWarned = false;
		if (!this.#gotFirstEvent) {
			this.#gotFirstEvent = true;
			this.#firstEventResolve?.();
		}
		const sink = {
			record: (kind, text) => this.#activity?.record(kind, text),
			text: (text, assistant) => {
				if (assistant) this.#assistantText.push(text);
				this.#activity?.record("text", text);
			},
			tool: (name, input) => {
				const detail = typeof input?.command === "string" ? input.command : input?.file_path ?? input?.path ?? input?.pattern ?? "";
				this.#activity?.record("tool", `${name ?? "tool"} ${detail}`.trim());
			},
			session: (sessionId) => this.#activity?.meta("sessionId", sessionId),
			usage: (usage) => {
				if (typeof usage?.billable === "boolean") this.#credits.billable = usage.billable;
				if (typeof usage?.model === "string") this.#credits.model = usage.model;
			},
			billable: () => this.#credits.billable,
			modelName: () => this.#credits.model,
			credits: (credits) => this.#activity?.meta("credits", credits),
			cost: (usd) => {
				this.#costUsd = usd;
				this.#activity?.meta("costUsd", usd);
			},
			result: (text, isError) => {
				this.#resultEvent = { text, isError };
				this.#settledText = text;
				this.#activity?.finish(isError ? "error" : "completed", text || (!isError ? this.#assistantText.at(-1) : undefined) || undefined);
			},
		};
		this.#driver.consume(event, sink);
	}

	/**
	* CLI 长时间无输出时,每个静默周期只唤醒父 agent 一次
	* (进程挂起、模型排队、网络中断)。父 agent 随后可以
	* 查询 sub_agent_status、继续等待或中断,而不是盲目挂着。
	*/
	#checkStall() {
		if (this.#stallWarned || this.#exitInfo || this.#cancelled) return;
		if (this.#warnAfterFirstEvent && !this.#gotFirstEvent) return;
		const idleSeconds = Math.round((Date.now() - this.#lastEventAt) / 1000);
		if (idleSeconds < this.#stallWarnSeconds) return;
		this.#stallWarned = true;
		this.#activity?.record("error", `no output for ${idleSeconds}s — warned the parent`);
		const agent = this.#parentAgent;
		if (!agent || typeof agent.followup !== "function") return;
		try {
			agent.followup(createUserMessage({
				content: [{
					type: "text",
					text: `⚠️ 子代理已 ${idleSeconds} 秒没有任何输出(可能卡住、网络不通或模型排队)。运行 id: ${this.#id}。你可以调用 sub_agent_status 查看详情并决定继续等待或中断。`,
				}],
				source: {
					kind: "subagent-settled",
					form: "notice",
					summary: boundContextSummary(`子代理无输出 ${idleSeconds} 秒`),
					senderSessionId: this.#id,
				},
			}));
		} catch {}
	}

	/** 等待子进程收敛,再把转录映射为结果。 */
	async #attempt() {
		try {
			await this.#waitForExit();
			if (this.#spawnError) throw this.#spawnError;
			if (this.#resultEvent) {
				if (this.#resultEvent.isError) {
					return {
						output: this.#collectOutput(),
						diagnostic: this.#resultDiagnostic(),
						stopReason: "error",
					};
				}
				return { output: this.#collectOutput(), stopReason: "completed" };
			}
			// 没有终止 result 事件的驱动(opencode/pi)以进程退出作为收敛信号。
			const exitCode = this.#exitInfo?.code;
			if (!this.#driver.usesResultEvent && !this.#timedOut && exitCode === 0) {
				this.#activity?.finish("completed", this.#assistantText.at(-1) || undefined);
				return { output: this.#collectOutput(), stopReason: "completed" };
			}
			if (this.#timedOut) throw new Error(`timed out after ${this.#timeoutMs / 1000}s`);
			throw new Error(
				`CLI exited (code=${exitCode} signal=${this.#exitInfo?.signal}) without a result event`,
			);
		} finally {
			if (this.#timeoutTimer) clearTimeout(this.#timeoutTimer);
		}
	}

	#collectOutput() {
		const text = this.#settledText || this.#assistantText.join("");
		return text ? [{ type: "text", text }] : [];
	}

	#collectDiagnostic() {
		const runnerErr = this.#runnerErrPath ? readTail(this.#runnerErrPath, 2048) : "";
		const pieces = [readTail(this.#errPath), runnerErr, this.#exitInfo && `exit code=${this.#exitInfo.code} signal=${this.#exitInfo.signal}`].filter(Boolean);
		return pieces.join("\n") || undefined;
	}

	#resultDiagnostic() {
		const subtype = this.#resultEvent?.subtype ?? "error";
		const errors = Array.isArray(this.#resultEvent?.errors) ? this.#resultEvent.errors.join("; ") : "";
		const result = this.#settledText;
		return [subtype, result, errors, readTail(this.#errPath)].filter(Boolean).join(" — ");
	}

	#waitForExit() {
		if (this.#exitInfo) return Promise.resolve();
		return new Promise((resolve) => this.#child.once("close", resolve));
	}

	#killTree() {
		if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
		if (platform === "win32") {
			const killer = spawn("taskkill", ["/pid", String(this.#child.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.on("error", () => this.#child.kill("SIGKILL"));
			return;
		}
		// detached: true 让 CLI 成为进程组长,杀组才能连它的 shell 子作业一起带走;
		// 只 kill 组长会留下 sleep/test 之类的孤儿进程继续跑。
		try {
			process.kill(-this.#child.pid, "SIGKILL");
		} catch {
			try {
				this.#child.kill("SIGKILL");
			} catch {}
		}
	}
}
//#endregion

//#region 探测(设置页 RPC)
/**
* 读取 CodeBuddy CLI 自己缓存的模型目录(`~/.codebuddy/local_storage/entry_*.info`),
* 返回模型 id → 额度倍率。该文件由 CLI 在登录后同步,取修改时间最新且
* 含模型列表的一份;读不到就返回空,设置页不显示倍率。
*/
function codebuddyRates() {
	const dir = join(homedir(), ".codebuddy", "local_storage");
	let entries;
	try {
		entries = readdirSync(dir);
	} catch {
		return {};
	}
	let newest = null;
	for (const entry of entries) {
		if (!entry.endsWith(".info")) continue;
		const file = join(dir, entry);
		try {
			const models = JSON.parse(readFileSync(file, "utf8"))?.[0]?.data?.models;
			if (!Array.isArray(models) || models.length === 0) continue;
			const mtime = statSync(file).mtimeMs;
			if (!newest || mtime > newest.mtime) newest = { mtime, models };
		} catch {}
	}
	const rates = {};
	for (const model of newest?.models ?? []) {
		const id = String(model?.id ?? "");
		const match = /x([0-9]+(?:\.[0-9]+)?)\s*credits/.exec(String(model?.credits ?? ""));
		if (id && match) rates[id] = `${match[1]}x`;
	}
	return rates;
}
const PROBE_TTL_MS = 5 * 60 * 1000;
const probeCache = new Map();
const LATEST_TTL_MS = 10 * 60 * 1000;
const latestCache = new Map();
/** 可自动更新的后端:更新命令。 */
const UPDATE_ARGS = {
	qoder: ["update"],
	qodercn: ["update"],
	opencode: ["upgrade"],
	pi: ["update"],
	codebuddy: ["update"],
	codex: ["update"],
	claude: ["update"],
};
/** 从 npm 查询最新版的后端。 */
const NPM_PACKAGES = {
	codex: "@openai/codex",
	claude: "@anthropic-ai/claude-code",
	codebuddy: "@tencent-ai/codebuddy-code",
	pi: "@earendil-works/pi-coding-agent",
};

/** 运行一次短命的 CLI 查询,并以去除首尾空白的 stdout 完成。 */
function runCli(binary, args, timeoutMs = 30000, env) {
	return new Promise((resolve, reject) => {
		const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(env ? { env } : {}) });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`timed out: ${args.join(" ")}`));
		}, timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(stdout);
			else reject(new Error(stderr.trim() || `exit code ${code}`));
		});
	});
}

/** 模型清单缓存:按后端名,5 分钟 TTL(与设置页 probe 一致)。 */
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const listModelsCache = new Map();

/**
* 运行驱动的 modelArgs(如 `qodercli --list-models`)并解析可用模型 id,
* 供 `list_models_<provider>` 工具转述给模型。失败保留为可诊断文本。
*/
async function listModelsFor(spec) {
	const hit = listModelsCache.get(spec.name);
	if (hit && Date.now() - hit.at < MODELS_CACHE_TTL_MS) return hit.value;
	let value;
	try {
		if (!spec.binary || !existsSync(spec.binary)) {
			value = { ok: false, models: [], error: `CLI binary not found for backend ${spec.name}. Install the CLI, sign in, or set a binary path in the plugin settings.` };
		} else {
			const driver = DRIVERS[spec.driver] ?? DRIVERS["qoder-json"];
			const spawnSpec = spawnCommand(spec.driver, spec);
			const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : undefined;
			if (typeof driver.models === "function") {
				value = { ok: true, models: driver.models(), error: null };
			} else {
				const output = await runCli(spawnSpec.command, [...spawnSpec.prefix, ...driver.modelArgs()], 30000, env);
				value = { ok: true, models: driver.parseModels(output), error: null };
			}
		}
	} catch (error) {
		value = { ok: false, models: [], error: String(error?.message ?? error).slice(0, 512) };
	}
	listModelsCache.set(spec.name, { at: Date.now(), value });
	return value;
}

function parseVersionParts(value) {
	const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? "").replace(/^v/i, "").trim());
	if (!match) return null;
	return { numbers: match[1].split(".").map(Number), prerelease: match[2] ?? "" };
}
function compareVersions(a, b) {
	const left = parseVersionParts(a);
	const right = parseVersionParts(b);
	if (!left || !right) return 0;
	const length = Math.max(left.numbers.length, right.numbers.length);
	for (let i = 0; i < length; i += 1) {
		const x = left.numbers[i] ?? 0;
		const y = right.numbers[i] ?? 0;
		if (x !== y) return x > y ? 1 : -1;
	}
	if (left.prerelease === right.prerelease) return 0;
	if (!left.prerelease) return 1;
	if (!right.prerelease) return -1;
	return left.prerelease > right.prerelease ? 1 : -1;
}
/** 查询后端最新版本:Qoder 用 update --check,其余支持的后端查 npm。 */
async function latestVersionFor(spec) {
	const hit = latestCache.get(spec.name);
	if (hit && Date.now() - hit.at < LATEST_TTL_MS) return hit.value;
	let latest = null;
	try {
		if (spec.name === "qoder" || spec.name === "qodercn") {
			const spawnSpec = spawnCommand(spec.driver, spec);
			const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : undefined;
			const output = await runCli(spawnSpec.command, [...spawnSpec.prefix, "update", "--check"], 20000, env);
			const versions = [...String(output).matchAll(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)].map((match) => match[1]);
			latest = versions.at(-1) ?? null;
		} else if (NPM_PACKAGES[spec.name]) {
			const response = await fetch(`https://registry.npmjs.org/${NPM_PACKAGES[spec.name]}/latest`, { signal: AbortSignal.timeout(6000) });
			if (response.ok) {
				const data = await response.json();
				if (typeof data?.version === "string") latest = data.version;
			}
		}
	} catch {}
	latestCache.set(spec.name, { at: Date.now(), value: latest });
	return latest;
}

/** 某个后端的存在性、版本和模型目录,带 TTL 缓存。 */
async function probeBackend(spec) {
	const hit = probeCache.get(spec.name);
	if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.value;
	const driver = DRIVERS[spec.driver] ?? DRIVERS["qoder-json"];
	const rates = typeof driver.rates === "function" ? driver.rates() : undefined;
	const value = { name: spec.name, driver: spec.driver, binary: spec.binary ?? null, exists: false, version: null, latestVersion: null, updateAvailable: false, models: [], rates, error: null };
	if (!spec.binary || !existsSync(spec.binary)) {
		value.error = "CLI binary not found. Install the CLI or set a binary path.";
	} else {
		try {
			const spawnSpec = spawnCommand(spec.driver, spec);
			const run = (args) => runCli(spawnSpec.command, [...spawnSpec.prefix, ...args], 30000, spawnSpec.env ? { ...process.env, ...spawnSpec.env } : undefined);
			const rawVersion = (await run(["--version"])).trim().split(/\r?\n/)[0];
			value.version = (/(\d+\.\d+\.\d+[\w.-]*)/.exec(rawVersion) ?? [rawVersion])[0];
			value.models = typeof driver.models === "function" ? driver.models() : driver.parseModels(await run(driver.modelArgs()));
			value.exists = true;
			value.latestVersion = await latestVersionFor(spec);
			value.updateAvailable = Boolean(value.latestVersion && value.version && compareVersions(value.latestVersion, value.version) > 0);
		} catch (error) {
			value.error = String(error?.message ?? error).slice(0, 512);
		}
	}
	probeCache.set(spec.name, { at: Date.now(), value });
	return value;
}

/** 调用后端自带的更新命令,成功后重新探测版本。 */
async function updateBackend(spec, registry) {
	if (providerGate.active(spec.name) > 0) throw new Error("该后端还有运行中的子代理,请等它们结束后再更新");
	const args = UPDATE_ARGS[spec.name];
	if (!args) throw new Error("该后端不支持自动更新");
	const spawnSpec = spawnCommand(spec.driver, spec);
	const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : undefined;
	try {
		await runCli(spawnSpec.command, [...spawnSpec.prefix, ...args], 180000, env);
	} catch (error) {
		throw new Error(`CLI 更新失败: ${String(error?.message ?? error).slice(0, 300)}`);
	}
	probeCache.delete(spec.name);
	latestCache.delete(spec.name);
	const nextSpec = registry.get(spec.name) ?? builtinSpec(spec.name) ?? spec;
	return probeBackend(nextSpec);
}

/**
* 通过 Codex 订阅插件所用的同一条已认证 /api 桥提供设置页接口:
* 每个端点一个 POST 路由,使用 `{type,rpcId,result}`
* 信封。无凭据宿主(headless)中不存在,设置页也无意义。
*/
function registerProbeRoutes(connection, registry) {
	const route = (endpoint, handle) => connection.fetch.register({
		path: `/api/qoder-subagent/${endpoint}`,
		methods: ["POST"],
		requestBody: "buffered",
		async fetch(request) {
			const method = `qoder-subagent/${endpoint}`;
			let envelope;
			try {
				envelope = await request.json();
			} catch {
				return Response.json({ type: "server-response", rpcId: null, result: { ok: false, error: { code: "invalid", message: "invalid JSON", details: { issues: [] } } } });
			}
			let result;
			try {
				if (envelope?.method !== method) throw new Error("method mismatch");
				result = { ok: true, value: await handle(envelope.payload ?? {}, request.signal) };
			} catch (error) {
				result = { ok: false, error: { code: "internal", message: "qoder-subagent probe failed", details: { issues: [String(error?.message ?? error).slice(0, 256)] } } };
			}
			return Response.json({ type: "server-response", rpcId: envelope?.rpcId ?? null, result });
		},
	});
	return [
		route("probe", (payload) => {
			const name = String(payload?.name ?? "");
			const spec = registry.get(name) ?? builtinSpec(name);
			if (!spec) throw new Error("unknown provider");
			return probeBackend(spec);
		}),
		route("refresh", (payload) => {
			const name = String(payload?.name ?? "");
			probeCache.delete(name);
			latestCache.delete(name);
			const spec = registry.get(name) ?? builtinSpec(name);
			if (!spec) throw new Error("unknown provider");
			return probeBackend(spec);
		}),
		route("update", (payload) => {
			const name = String(payload?.name ?? "");
			const spec = registry.get(name) ?? builtinSpec(name);
			if (!spec) throw new Error("unknown provider");
			return updateBackend(spec, registry);
		}),
		route("activity", (payload) => ({ run: activityLedger.view(String(payload?.runId ?? "")), now: Date.now() })),
	];
}
//#endregion

//#region 装配
/** 把可能是 volatile 引用的 `providers` 配置字段展开为普通数组。 */
function readProviders(config) {
	const raw = typeof config?.providers?.get === "function" ? config.providers.get() : config?.providers;
	return Array.isArray(raw) ? raw : [];
}

/** 读取可能是 volatile 引用的标量配置字段。 */
function readScalar(value, fallback) {
	const raw = typeof value?.get === "function" ? value.get() : value;
	return raw ?? fallback;
}

/** 把一条原始后端配置规范化为解析后的 spec(自动探测可执行文件)。 */
function normalizeSpec(entry) {
	const models = Array.isArray(entry.models) && entry.models.length > 0
		? entry.models
		: entry.model
			? [entry.model]
			: [];
	return {
		name: entry.name,
		driver: entry.driver ?? "qoder-json",
		binary: resolveBinary(entry.name, entry.binary),
		permissionMode: entry.permissionMode ?? "bypass_permissions",
		models,
		allowedWaitSeconds: entry.allowedWaitSeconds ?? 300,
		reasoningEffort: entry.reasoningEffort ?? "auto",
		contextWindow: entry.contextWindow ?? undefined,
		timeoutSeconds: entry.timeoutSeconds ?? undefined,
		stallWarnSeconds: entry.stallWarnSeconds ?? 90,
		extraArgs: entry.extraArgs ?? [],
		maxConcurrency: entry.maxConcurrency ?? 2,
		mirrorSessions: entry.mirrorSessions !== false,
	};
}

/** 把一条内置配置解析为 spec,即使它当前尚未启用。 */
function builtinSpec(name) {
	const entry = BUILTIN_PROVIDERS.find((candidate) => candidate.name === name);
	return entry ? normalizeSpec(entry) : undefined;
}

/** 把一条账本运行渲染成紧凑、上下文安全的摘要,供模型读取。 */
function digestRun(run, eventBudget) {
	const credits = run.credits
		? ` | credits: ${run.credits.total > 0 ? run.credits.total.toFixed(4) : run.credits.billable === false ? "free" : "0"}`
		: typeof run.costUsd === "number"
			? ` | cost: $${run.costUsd.toFixed(4)}`
			: "";
	const idleSeconds = run.status === "running" ? Math.round((Date.now() - (run.events.at(-1)?.t ?? run.startedAt)) / 1000) : 0;
	const idle = run.status === "running" ? ` | idle: ${idleSeconds}s${run.stallWarnSeconds > 0 && idleSeconds >= run.stallWarnSeconds ? " (⚠️ possibly stalled)" : ""}` : "";
	const queue = run.queue ? ` | queued #${run.queue.position} (waited ${run.queue.waitedSeconds}s)` : "";
	const head = `run ${run.id} | ${run.provider} | ${run.status} | ${Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000)}s | label: ${run.label || "(none)"}${run.sessionId ? ` | cli session: ${run.sessionId}` : ""}${credits}${idle}${queue}`;
	const events = run.events.slice(-eventBudget).map((event) => `  [+${Math.round((event.t - run.startedAt) / 1000)}s] ${event.kind}: ${event.text.slice(0, 200).replace(/\s+/g, " ")}`);
	const omitted = run.events.length - events.length;
	return [head, ...(omitted > 0 ? [`  … (${omitted} earlier events omitted)`] : []), ...events].join("\n");
}

//#region 委派工具(自注册,替代 dsh-tool-subagent 实例)
/** 与官方 dsh-tool-subagent 相同的委派指引 section;自注册后仍需自己挂,避免破坏既有 agent 体验。 */
const DELEGATION_SECTION = "tool:subagent";

/**
* 委派工具定义:参数与输出形状对齐官方 dsh-tool-subagent 的旧工具
* (description/name/prompt、`started subagent <id>` 回显、presentationMeta),
* 额外开放可选的 model / reasoning_effort 按次指定。
*/
function delegationToolDefinition(ctx, providerName, toolName) {
	const modelsTool = `list_models_${providerName}`;
	return defineTool({
		name: toolName,
		host: "independent",
		guidance: {
			section: DELEGATION_SECTION,
			order: "TOOL_SUBAGENT",
			retirement: "The subagent delegation tools are no longer available. Their instructions no longer apply.",
			text: (available) => `Start independent delegations with ${available.map((name) => `\`${name}\``).join(" or ")} together in one assistant message and continue useful work while they run. The concurrency limit of all the subagents is ${ctx.subagents.maxActiveSubagents}. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn. Collect the subagent results required to complete the task before giving the user a final answer.\n\nBash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly. The agent integrating the work must review the final diff and run relevant tests.`,
		},
		description: `Delegate a self-contained task to the ${providerName} external-CLI subagent (a separate agent that works in its own context) to offload focused, independent work — research, a scoped implementation, an analysis — so it does not consume this conversation's context. The subagent returns its result, not its intermediate steps. This tool starts an independently managed subagent and immediately returns its name. If you are still online when it finishes, the runtime automatically delivers its completion notice. The notice includes the final answer unless the child sent you a message just before finishing. This backend does not accept follow-up messages. Pass \`model\` and/or \`reasoning_effort\` to pick a specific backend model and thinking budget for this call; omit them to use the backend's configured values. Call \`${modelsTool}\` to list the models this backend account can use.`,
		parameters: {
			description: {
				type: "string",
				required: true,
				description: "A short (3-5 word) description of the delegated task, for display. Use the language of the user's current request.",
			},
			name: {
				type: "string",
				description: "Optional short name for the subagent, unique among the subagents you create: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. Omitted names default to agent-1, agent-2, and so on.",
			},
			prompt: {
				type: "string",
				required: true,
				description: "The complete, self-contained task for the subagent. It does not share this conversation's context, so include everything it needs.",
			},
			model: {
				type: "string",
				description: `Backend model id for this delegation; pick one listed by \`${modelsTool}\`. Omit to use the backend's configured model chain.`,
			},
			reasoning_effort: {
				type: "string",
				description: "Thinking budget for this delegation: auto/none/low/medium/high/xhigh/max/ultracode. Omit to use the backend's configured value.",
			},
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					kind: {
						type: "string",
						required: true,
						const: "activation",
					},
					name: {
						type: "string",
						required: true,
					},
				},
			},
			render: (_args, value) => [{ type: "text", text: `started subagent ${value.name}` }],
			presentationMeta: (_args, value) => ({
				kind: value.kind,
				name: value.name,
			}),
		},
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const parent = exec.agent;
			if (!parent) throw new ToolContextUnavailableError("subagent tool requires a calling agent (exec.agent was undefined)");
			const agentOptions = agentOptionsFromArgs(args);
			const activation = await ctx.subagents.startActivation({
				provider: providerName,
				label: args.description,
				...(args.name === undefined ? {} : { name: args.name }),
				prompt: [{ type: "text", text: args.prompt }],
				parent,
				...(agentOptions === undefined ? {} : { agentOptions }),
				signal: exec.signal,
				delivery: "parent",
			});
			return { kind: "activation", name: activation.name };
		},
	});
}

/** 注册一个后端的委派工具;返回注销函数。 */
function registerDelegationTool(ctx, providerName, toolName) {
	return ctx.effect(() => ctx.tools.register(delegationToolDefinition(ctx, providerName, toolName)));
}

/**
* 模型清单工具 `list_models_<provider>`(不用 `list_subagent_models`,
* 该名被 standard 预设的 spawn 工具占用):运行驱动的 modelArgs,
* 5 分钟缓存,失败时给出可诊断错误。
*/
function registerModelsTool(ctx, providerName, toolName, getSpec) {
	return ctx.effect(() => ctx.tools.register(defineTool({
		name: `list_models_${providerName}`,
		description: `List the model ids available on the ${providerName} backend CLI account (result is cached for 5 minutes). Use an id from this list as the \`model\` argument of \`${toolName}\`.`,
		parameters: {},
		output: {
			schema: { type: "string" },
			render: (_args, result) => [{ type: "text", text: result }],
		},
		isConcurrencySafe: () => true,
		async execute() {
			const spec = getSpec();
			if (!spec) return `backend ${providerName} is not enabled; enable it in the plugin settings first.`;
			const result = await listModelsFor(spec);
			if (!result.ok) return `Failed to list ${providerName} models: ${result.error}. Fix the backend CLI (install, sign in, or set its binary path) and retry; results are cached for 5 minutes.`;
			if (result.models.length === 0) return `The ${providerName} CLI reported no models. Check that the account has models available and the CLI is signed in.`;
			return `Models available on ${providerName}:\n${result.models.map((model) => `- ${model}`).join("\n")}`;
		},
	})));
}
//#endregion

/** 把已配置后端注册为 `ctx.subagents` 上的具名提供方。 */
function apply(ctx, config) {
	// 提供方 spec 实时读取,提供方集合则在
	// volatile 配置更新时重新对齐,因此在设置页增删后端
	// 无需重新注册提供方,也无需重启宿主。
	const liveSpec = (name) => {
		const entry = readProviders(config).find((candidate) => candidate.name === name);
		return entry ? normalizeSpec(entry) : undefined;
	};
	const registry = {
		list: () => readProviders(config).map((entry) => entry.name),
		get: (name) => liveSpec(name),
	};
	const schedule = () => ({
		specs: readProviders(config).map(normalizeSpec),
		mode: readScalar(config.scheduleMode, "priority"),
	});
	const registrations = new Map();

	const buildCommand = (providerName, toolName) => ctx.commands.register({
		name: `sub_${providerName}`,
		description: `把这一行任务交给 ${providerName} 子代理(经由 ${toolName} 工具调用,实时进度/扣费/完成通知齐全)`,
		input: { hint: "任务描述" },
		handler(invocation) {
			const task = invocation.rawInput.trim();
			if (!task) return { kind: "error", text: `用法: /sub_${providerName} <任务描述>` };
			try {
				invocation.agent.followup(createUserMessage({
					content: [{ type: "text", text: `请调用名为 ${toolName} 的委派工具(外部 CLI 子代理工具,不是 LLM provider;也不要改用 subagent/subagent_fork)把以下任务交给子代理(不要自己执行)。完成后把子代理的结果转述给我。\n\n任务:\n${task}` }],
					source: { kind: "user" },
				}));
				return { kind: "success", text: `已交给会话:即将用 ${toolName} 工具委派,实时进度会显示在工具行里。` };
			} catch (error) {
				return { kind: "error", text: `${providerName} 指令失败: ${String(error?.message ?? error).slice(0, 300)}` };
			}
		},
	});

	const syncBackends = () => {
		const entries = new Map();
		for (const entry of readProviders(config)) {
			if (!DRIVERS[entry.driver ?? "qoder-json"]) {
				ctx.logger?.warn?.(`dsh-subagent: unknown driver "${entry.driver}" for provider "${entry.name}", skipped`);
				continue;
			}
			if (!entries.has(entry.name)) entries.set(entry.name, entry);
		}
		for (const [providerName, record] of registrations) {
			if (entries.has(providerName)) continue;
			record.provider?.();
			record.command?.();
			record.tool?.();
			record.modelsTool?.();
			registrations.delete(providerName);
		}
		for (const [providerName, entry] of entries) {
			let record = registrations.get(providerName);
			if (!record) {
				record = { provider: undefined, command: undefined, tool: undefined, modelsTool: undefined };
				registrations.set(providerName, record);
			}
			if (!record.tool) {
				record.tool = registerDelegationTool(ctx, providerName, toolNameOf(entry));
			}
			if (!record.modelsTool) {
				record.modelsTool = registerModelsTool(ctx, providerName, toolNameOf(entry), () => liveSpec(providerName));
			}
			if (!record.provider) {
				record.provider = ctx.subagents.registerProvider(new QoderJsonProvider(
					providerName,
					() => liveSpec(providerName),
					(id) => ctx.get("agents")?.get?.(id),
					schedule,
					(input) => mirrorRunSession(ctx, input),
				));
			}
			// 只有本机确实存在对应 CLI 时斜杠指令才有用;
			// 否则跳过,避免指令菜单出现死路。
			const commandBinary = resolveBinary(providerName, entry.binary);
			const commandAvailable = Boolean(commandBinary && existsSync(commandBinary));
			if (commandAvailable && !record.command) record.command = buildCommand(providerName, toolNameOf(entry));
			else if (!commandAvailable && record.command) {
				record.command();
				record.command = undefined;
			}
		}
	};
	ctx.effect(() => {
		syncBackends();
		const off = ctx.on("loader/volatile-update", (paths) => {
			if (paths.some((path) => path[0] === "providers")) {
				// 后端增删或路径变更时,模型清单缓存立即失效。
				listModelsCache.clear();
				syncBackends();
			}
		});
		return () => {
			off?.();
			for (const record of registrations.values()) {
				record.provider?.();
				record.command?.();
				record.tool?.();
				record.modelsTool?.();
			}
			registrations.clear();
		};
	});
	ctx.effect(() => {
		const dispose = ctx.tools.register(defineTool({
			name: "qoder_stop",
			description: "Stop one running external-CLI subagent delegation, cancelling it through its own abort path so the parent receives a cancellation instead of a model-fallback retry. Pass the run id printed by a delegation (`started subagent <id>`) or listed by sub_agent_status; omit it to list the currently running ids. Runs recovered from an earlier dsh process fall back to signalling the recorded detached process group.",
			parameters: {
				run_id: {
					type: "string",
					description: "Run id to stop. Omit to list the currently running run ids.",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, result) => [{ type: "text", text: result }],
			},
			execute(args) {
				const runId = typeof args?.run_id === "string" ? args.run_id.trim() : "";
				const running = activityLedger.runs.filter((run) => run.status === "running");
				if (runId === "") {
					return Promise.resolve(running.length === 0
						? "no running external subagent run to stop"
						: `running runs: ${running.map((run) => `${run.id} (${run.label || run.provider})`).join("; ")}. Pass run_id to stop one.`);
				}
				const run = activityLedger.view(runId);
				if (!run) return Promise.resolve(`unknown run id ${runId}; running: ${running.map((candidate) => candidate.id).join(", ") || "(none)"}`);
				if (run.status !== "running") return Promise.resolve(`run ${runId} is already ${run.status}; nothing to stop`);
				const cancel = stopHandles.get(runId);
				if (cancel) {
					cancel();
					return Promise.resolve(`cancelled ${runId} through its abort path; the parent delegation receives a cancellation.`);
				}
				return Promise.resolve(stopRecoveredRun(runId));
			},
		}));
		return () => dispose?.();
	});
	ctx.effect(() => {
		const dispose = ctx.tools.register(defineTool({
			name: "sub_agent_status",
			description: "Check progress of background external-CLI subagent delegations at any time. Omit run_id to list recent runs with their latest activity; pass the run id returned by a delegation (`started subagent <id>`) for that run's event transcript (thinking, tool calls, output). Use this instead of blind sleeping when asked how a delegated child is going.",
			parameters: {
				run_id: {
					type: "string",
					description: "Run id from a delegation tool result. Omit to list recent runs.",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, result) => [{ type: "text", text: result }],
			},
			execute(args) {
				const runId = args?.run_id ? String(args.run_id) : undefined;
				if (runId) {
					const run = activityLedger.view(runId);
					return Promise.resolve(run ? digestRun(run, 40) : `unknown run id ${runId}; recent ids: ${activityLedger.runs.map((candidate) => candidate.id).join(", ") || "(none)"}`);
				}
				const runs = activityLedger.recent(6);
				if (runs.length === 0) return Promise.resolve("no external subagent runs recorded yet");
				return Promise.resolve(runs.map((run) => digestRun(run, 5)).join("\n\n"));
			},
		}));
		return () => dispose?.();
	});
	ctx.effect(() => {
		const dispose = ctx.commands.register({
			name: "sub_agent_status",
			description: "查看已启用外包子代理的运行状态与最近事件",
			input: { hint: "run_id(可省略,默认列出最近运行)" },
			handler(invocation) {
				const runId = invocation.rawInput.trim();
				if (runId) {
					const run = activityLedger.view(runId);
					return {
						kind: "success",
						text: run ? digestRun(run, 40) : `未找到运行 ${runId};最近运行: ${activityLedger.runs.map((candidate) => candidate.id).join(", ") || "(无)"}`,
					};
				}
				const runs = activityLedger.recent(Math.min(24, Math.max(1, readScalar(config.statusListLimit, 16))));
				return { kind: "success", text: runs.length ? runs.map((run) => digestRun(run, 8)).join("\n\n") : "暂无外包子代理运行记录" };
			},
		});
		return () => dispose?.();
	});
	ctx.effect(() => {
		resumePersistedRuns(ctx);
		return () => {};
	});
	ctx.inject(["connection"], (scoped) => {
		scoped.effect(() => {
			const disposers = registerProbeRoutes(scoped.connection, registry);
			return () => disposers.forEach((dispose) => dispose());
		});
	});
	ctx.inject(["systemPrompt"], (scoped) => {
		scoped.effect(() => scoped.systemPrompt.variable("subagent_backends", () => backendGuide(
			readProviders(config),
			readScalar(config.scheduleMode, "priority"),
			(name) => providerGate.active(name),
		)), "dsh-subagent: backend guide");
	});
}
//#endregion

export { Config, apply, inject, name };
