/**
* 运行账本与"重启后停止"的工具函数。单独成模块,
* 不依赖 @deepseek-ai 运行时,回归测试可直接导入。
*/
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 索引文件与内存账本共同保留的最近运行条数上限。 */
export const MAX_RUNS = 24;

/** 运行账本目录:$DSH_HOME/storages/dsh-subagent/runs。 */
export const RUNS_DIR = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "storages", "dsh-subagent", "runs");
const INDEX_PATH = join(RUNS_DIR, "index.json");

export function ensureRunsDir() {
	try {
		mkdirSync(RUNS_DIR, { recursive: true });
	} catch {}
}
export function readRunIndex() {
	try {
		const data = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
		return Array.isArray(data) ? data : [];
	} catch {
		return [];
	}
}
export function writeRunIndex(runs) {
	try {
		ensureRunsDir();
		const tmp = `${INDEX_PATH}.tmp`;
		writeFileSync(tmp, JSON.stringify(runs.slice(0, MAX_RUNS), null, 1));
		renameSync(tmp, INDEX_PATH);
	} catch {}
}
/** 按 id 合并写回索引:已存在的记录被覆盖字段合并,新记录插到最前。 */
export function upsertRunIndex(meta) {
	const runs = readRunIndex();
	const at = runs.findIndex((run) => run.id === meta.id);
	if (at >= 0) runs[at] = { ...runs[at], ...meta };
	else runs.unshift(meta);
	writeRunIndex(runs);
}

/**
* 决定一条持久化索引记录在宿主重启接管时的收尾策略。
* - fail-queued:排队中的委派从未真正开始,直接记失败,不补发通知;
* - replay:索引里仍是 running,CLI 在停机期间结束,补发完成通知;
* - silent-mark:索引里已是终态,旧进程已交付过结果,静默补 notified 标记。
* @param meta - 索引里的一条运行记录。
* @returns {"fail-queued"|"replay"|"silent-mark"}
*/
export function planResumedRun(meta) {
	if (meta?.status === "queued") return "fail-queued";
	if (meta?.status === "running") return "replay";
	return "silent-mark";
}

/**
* Fallback stop for runs recovered from the on-disk ledger after a dsh restart:
* the in-process cancel closure is gone, so signal the recorded detached
* process group instead. Refuses unless /proc/<pid>/cmdline is a qoder CLI.
* @param runId - delegated run id.
* @returns a human-readable result for qoder_stop.
*/
export function stopRecoveredRun(runId) {
	try {
		const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh");
		const indexPath = join(home, "storages", "dsh-subagent", "runs", "index.json");
		const records = JSON.parse(readFileSync(indexPath, "utf8"));
		const record = Array.isArray(records) ? records.find((candidate) => candidate && candidate.id === runId) : undefined;
		if (!record) return `run ${runId} is not in the on-disk ledger; nothing to kill`;
		if (record.status !== "running") return `run ${runId} is ${record.status} on disk; nothing to kill`;
		const pid = Number(record.pid);
		if (!Number.isInteger(pid) || pid <= 0) return `run ${runId} has no pid; cannot stop it`;
		if (process.platform === "win32") {
			spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref();
			return `killed the process tree of pid ${pid} for recovered run ${runId}`;
		}
		const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		if (!/qodercli/i.test(cmdline)) return `pid ${pid} is not a qoder CLI; refusing to kill it`;
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			process.kill(pid, "SIGTERM");
		}
		const escalate = setTimeout(() => {
			try { process.kill(-pid, "SIGKILL"); } catch {}
		}, 5000);
		if (typeof escalate.unref === "function") escalate.unref();
		return `signalled the process group of pid ${pid} for recovered run ${runId}`;
	} catch (error) {
		return `could not stop ${runId}: ${error?.message ?? error}`;
	}
}
