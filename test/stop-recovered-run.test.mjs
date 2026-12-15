import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// DSH_HOME 必须在 import run-index.js 之前设置:模块在加载时计算 RUNS_DIR/INDEX_PATH。
const home = mkdtempSync(join(tmpdir(), "dsh-stop-test-"));
process.env.DSH_HOME = home;
const runsDir = join(home, "storages", "dsh-subagent", "runs");
mkdirSync(runsDir, { recursive: true });
const { stopRecoveredRun, upsertRunIndex, readRunIndex } = await import("../lib/run-index.js");

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const waitDead = async (pid, ms = 3000) => {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (!alive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return !alive(pid);
};
const children = [];
const spawnDetached = (command, args = []) => {
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.unref();
	children.push(child.pid);
	return child.pid;
};

after(() => {
	for (const pid of children) {
		try { process.kill(-pid, "SIGKILL"); } catch {}
		try { process.kill(pid, "SIGKILL"); } catch {}
	}
	rmSync(home, { recursive: true, force: true });
});

test("账本里没有的 run 拒绝停止", () => {
	writeFileSync(join(runsDir, "index.json"), "[]");
	assert.match(stopRecoveredRun("missing-run"), /not in the on-disk ledger/);
});

test("已完成的 run 拒绝停止", () => {
	writeFileSync(join(runsDir, "index.json"), JSON.stringify([
		{ id: "done-1", status: "completed", pid: 1234 },
	]));
	assert.match(stopRecoveredRun("done-1"), /is completed on disk; nothing to kill/);
});

test("running 但没有 pid 时拒绝", () => {
	writeFileSync(join(runsDir, "index.json"), JSON.stringify([
		{ id: "nopid-1", status: "running", pid: null },
	]));
	assert.match(stopRecoveredRun("nopid-1"), /has no pid; cannot stop it/);
});

test("pid 不是 qodercli 时拒绝 kill(不误杀无关进程)", { skip: process.platform === "win32" }, async () => {
	const pid = spawnDetached("sleep", ["30"]);
	writeFileSync(join(runsDir, "index.json"), JSON.stringify([
		{ id: "wrong-1", status: "running", pid },
	]));
	assert.match(stopRecoveredRun("wrong-1"), /is not a qoder CLI; refusing to kill it/);
	assert.equal(alive(pid), true, "无关进程必须仍然活着");
	try { process.kill(pid, "SIGKILL"); } catch {}
});

test("qodercli 进程组被 stopRecoveredRun 终止", { skip: process.platform === "win32" }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-fake-cli-"));
	const binary = join(dir, "qodercli");
	writeFileSync(binary, "#!/bin/sh\nsleep 30\n");
	chmodSync(binary, 0o755);
	const pid = spawnDetached(binary);
	writeFileSync(join(runsDir, "index.json"), JSON.stringify([
		{ id: "kill-1", status: "running", pid, label: "fake" },
	]));
	const result = stopRecoveredRun("kill-1");
	assert.match(result, /signalled the process group/);
	assert.equal(await waitDead(pid), true, "进程应被终止");
	rmSync(dir, { recursive: true, force: true });
});

test("upsertRunIndex 按 id 合并字段(notified 标记不会丢其它字段)", () => {
	writeFileSync(join(runsDir, "index.json"), "[]");
	upsertRunIndex({ id: "merge-1", status: "running", notified: false, label: "x" });
	upsertRunIndex({ id: "merge-1", notified: true });
	const [record] = readRunIndex();
	assert.equal(record.status, "running");
	assert.equal(record.label, "x");
	assert.equal(record.notified, true);
});
