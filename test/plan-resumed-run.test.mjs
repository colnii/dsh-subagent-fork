import assert from "node:assert/strict";
import { test } from "node:test";
import { planResumedRun } from "../lib/run-index.js";

// issue #10:resumePersistedRuns 的通知条件——终态记录静默标记 notified,
// 只有原 status: "running" 的记录才补发完成通知。

test("queued → fail-queued(从未真正开始,不补发通知)", () => {
	assert.equal(planResumedRun({ id: "q", status: "queued" }), "fail-queued");
});

test("running → replay(停机期间结束,补发完成通知)", () => {
	assert.equal(planResumedRun({ id: "r", status: "running", pid: 1234 }), "replay");
});

test("终态 error/completed → silent-mark(旧进程已交付,静默标记)", () => {
	assert.equal(planResumedRun({ id: "e", status: "error" }), "silent-mark");
	assert.equal(planResumedRun({ id: "c", status: "completed" }), "silent-mark");
});

test("缺 status 或空记录按终态静默处理,绝不触发通知", () => {
	assert.equal(planResumedRun({ id: "x" }), "silent-mark");
	assert.equal(planResumedRun(null), "silent-mark");
	assert.equal(planResumedRun(undefined), "silent-mark");
});
