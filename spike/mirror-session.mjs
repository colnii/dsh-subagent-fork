/**
 * spike for dsh-subagent issue #6 — 把一次 Qoder 子代理运行镜像成只读 DSH 会话
 *
 * 验证内容(全部在临时目录,不碰真实 ~/.dsh):
 *   A. 在没有 live agent 的宿主上下文里,仅用 ctx.sessionData + ctx.sessions
 *      (jsonl 持久化后端)创建并进入一条会话、追加事件、flush 落盘。
 *   B. 事件最小合法形状:turn/step 边界、request/header、system/user/assistant/
 *      tool/result(compact stream)、tool/call 配对、subagent/descriptor、
 *      父会话 subagent/catalog。
 *   C. "重启"后(新建 cordis Context、同一 root)通过 sessionData.open 读回:
 *      read 模式(历史 API 路径)+ write 模式(SessionStore.prepare(restore))
 *      → deriveMessages() 验证。
 *   D. 负例:assistant/message 带 sourceEventSeqs、tool/result error 与
 *      isError 不一致 —— 都应被 Session.append 拒绝。
 *
 * 用法: node spike/mirror-session.mjs
 *        DSH_INSTALL_ROOT=<dsh 安装目录> node spike/mirror-session.mjs
 */

import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DSH_ROOT = process.env.DSH_INSTALL_ROOT
  ?? '/home/lumber/.nvm/versions/node/v24.24.0/lib/node_modules/@deepseek-ai/dsh'
const NM = join(DSH_ROOT, 'node_modules', '@deepseek-ai')

/** 按绝对路径导入 DSH 安装树内的包(ESM,内部依赖沿包目录向上解析)。 */
async function imp(pkg) {
  return await import(pathToFileURL(join(NM, pkg, 'lib', 'index.js')).href)
}

const results = []
function check(label, ok, detail = '') {
  results.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

/* ---------------- Phase 0: 装配最小 cordis 上下文 ---------------- */

async function boot(rootDir) {
  const [{ Context }, jsonl, dataPersisted, { default: SessionStore }] = await Promise.all([
    imp('cordis'),
    imp('dsh-session-persistence-jsonl'),
    imp('dsh-session-data-persisted'),
    imp('dsh-session-store'),
  ])
  const ctx = new Context()
  await ctx.plugin(jsonl.apply, { root: join(rootDir, 'sessions'), compression: 'none' })
  await ctx.plugin(dataPersisted.default)
  await ctx.plugin(SessionStore)
  return ctx
}

/* ---------------- 事件构造助手 ---------------- */

const { createUserMessage, createAssistantMessage, createSystemMessage, createToolResultMessage } =
  await imp('dsh-llm')
const { SessionId } = await imp('dsh-session')

const CWD = '/tmp/fork-spike'
const PROVIDER = 'qoder'
const MODEL = 'qoder-cli'

function ts() {
  return Date.now()
}

function textUserEvent(turn, step, text, source) {
  return [
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text }],
      source: source ?? { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  ]
}

/** assistant/message: 文本 + tool-call 块,compact provider stream。 */
function assistantEvent(turn, step, blocks, streamRecords, usage) {
  return [
    'assistant/message',
    {
      turn,
      step,
      message: createAssistantMessage({
        content: blocks,
        source: { provider: PROVIDER, model: MODEL },
      }),
      stream: streamRecords,
      ...(usage === undefined ? {} : { usage }),
    },
    { surfaceOp: 'append' },
  ]
}

function toolCallEvent(turn, step, callId, name, args) {
  return ['tool/call', { turn, step, callId, name, arguments: args }]
}

function toolResultEvent(turn, step, callId, text, isError = false) {
  return [
    'tool/result',
    {
      turn,
      step,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError }),
    },
    { surfaceOp: 'append' },
  ]
}

/* ---------------- 主流程 ---------------- */

const workRoot = mkdtempSync(join(tmpdir(), 'dsh-spike-'))
console.log(`临时目录: ${workRoot}`)

let ctx = await boot(workRoot)
const sessionData = ctx.sessionData
const sessions = ctx.sessions

// -- Phase A: 父会话(普通会话) --
const parentId = SessionId(randomUUID())
const parentData = await sessionData.create(parentId, { cwd: CWD })
const parent = sessions.prepare(parentData, { mode: 'create' })
sessions.enter(parent)
sessions.announce(parent)
parent.append([
  ['turn/start', { turn: 1 }],
  ['step/start', { turn: 1, step: 1 }],
  ['request/header', { header: { config: { provider: PROVIDER, model: MODEL } }, reason: 'initial' }],
  textUserEvent(1, 1, '父会话: 请一个子代理统计 repo 行数'),
  ['step/end', { turn: 1, step: 1 }],
  ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
])
check('父会话 append 成功', parent.seq > 0, `seq=${parent.seq}`)

// -- Phase B: 镜像子会话(origin=subagent, 无 live agent) --
const childId = SessionId(randomUUID())
const childData = await sessionData.create(childId, {
  cwd: CWD,
  origin: 'subagent',
  parentSession: parentId,
  delegationDepth: 1,
})
const child = sessions.prepare(childData, { mode: 'create' })
sessions.enter(child)
sessions.announce(child)

const callId = `call-${randomUUID()}`
const step1Stream = [
  { type: 'text-chunks', time0: ts(), index: 0, dt: [], texts: ['我先看一下仓库结构。'] },
  { type: 'tool-call-chunks', time0: ts(), index: 0, dt: [], id: callId, name: 'Bash', args: ['{"command":"wc -l src/*.js"}'] },
]
const step1Blocks = [
  { type: 'text', text: '我先看一下仓库结构。' },
  { type: 'tool-call', id: callId, name: 'Bash', arguments: '{"command":"wc -l src/*.js"}' },
]
const step2Stream = [
  { type: 'text-chunks', time0: ts(), index: 0, dt: [], texts: ['共 3 个文件、1986 行。'] },
]
const step2Blocks = [{ type: 'text', text: '共 3 个文件、1986 行。' }]

child.append([
  ['turn/start', { turn: 1 }],
  ['step/start', { turn: 1, step: 1 }],
  ['request/header', { header: { config: { provider: PROVIDER, model: MODEL } }, reason: 'initial' }],
  ['system/message', {
    turn: 1, step: 1,
    message: createSystemMessage('你是 qoder 子代理的运行镜像(只读)。'),
  }, { surfaceOp: 'append' }],
  textUserEvent(1, 1, '统计 /tmp/fork-spike/src 的 JS 行数'),
  assistantEvent(1, 1, step1Blocks, step1Stream, { input: 42, output: 18 }),
  toolCallEvent(1, 1, callId, 'Bash', '{"command":"wc -l src/*.js"}'),
  toolResultEvent(1, 1, callId, '  3 src/client.js\n  5 src/index.js'),
  ['step/end', { turn: 1, step: 1 }],
  ['step/start', { turn: 1, step: 2 }],
  assistantEvent(1, 2, step2Blocks, step2Stream, { input: 30, output: 12 }),
  ['step/end', { turn: 1, step: 2 }],
  ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ['subagent/descriptor', { version: 3, mode: 'one-shot', provider: 'qoder', label: '统计行数' }],
])
check('镜像子会话 append 成功', child.seq > 0, `seq=${child.seq}`)

// 另一个普通形态的镜像(origin 缺省 → 出现在主列表)也做一遍,验证派生正常
const plainId = SessionId(randomUUID())
const plainData = await sessionData.create(plainId, { cwd: CWD })
const plain = sessions.prepare(plainData, { mode: 'create' })
sessions.enter(plain)
sessions.announce(plain)
plain.append([
  ['turn/start', { turn: 1 }],
  ['step/start', { turn: 1, step: 1 }],
  textUserEvent(1, 1, '普通形态镜像:你好'),
  assistantEvent(1, 1, [{ type: 'text', text: '你好!' }],
    [{ type: 'text-chunks', time0: ts(), index: 0, dt: [], texts: ['你好!'] }]),
  ['step/end', { turn: 1, step: 1 }],
  ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
])
check('普通形态镜像会话 append 成功', plain.seq > 0, `seq=${plain.seq}`)

// -- Phase C: 父会话 catalog 事件(插件可写的对外 API 形状) --
parent.append('subagent/catalog', {
  version: 3,
  childId,
  childCreatedAt: child.header.createdAt,
  mode: 'continuable',
  label: '统计行数',
  name: 'qoder-run',
})
check('父会话 subagent/catalog append 成功', true)

// -- Phase D: live 验证 --
const parentMessages = parent.deriveMessages()
check('父会话 deriveMessages', parentMessages.length === 1, `${parentMessages.length} 条(1 user)`)
const childMessages = child.deriveMessages()
check('子会话 deriveMessages 角色序列',
  childMessages.map((m) => m.role).join(',') === 'system,user,assistant,tool,assistant',
  childMessages.map((m) => m.role).join(','))
const childHeader = child.requestHeader()
check('子会话 requestHeader 读回', childHeader?.config?.provider === PROVIDER, JSON.stringify(childHeader?.config))
check('子会话 deriveEventMessage(tool/result) 带 callId',
  childMessages.find((m) => m.role === 'tool')?.toolCallId === callId)

// -- Phase D3: 用 dsh-subagent 自己的解析器验证 descriptor 形状 --
// (子代理面板打开子会话时,validateAddress 依赖 subagent 投影;
// 投影定义未导出,foldSubagentDescriptor 是同一解析逻辑的纯函数出口)
const { foldSubagentDescriptor } = await imp('dsh-subagent')
const descriptorIdentity = foldSubagentDescriptor(await child.readEvents())
check('foldSubagentDescriptor 解析成功',
  descriptorIdentity?.mode === 'one-shot' && descriptorIdentity?.provider === 'qoder',
  JSON.stringify(descriptorIdentity))

// -- Phase D4: 负例(append 拒绝) --
// 负例用的错误顺序:第三个负例里 user/message 缺 message,会在 snapshot/验证阶段被拒
// 逐个 try,避免一次失败污染后续检查
let rejected = []
try {
  child.append('assistant/message', {
    turn: 1, step: 1,
    message: createAssistantMessage({ content: [{ type: 'text', text: 'x' }], source: { provider: PROVIDER, model: MODEL } }),
    stream: [{ type: 'text-chunks', time0: ts(), index: 0, dt: [], texts: ['x'] }],
  }, { surfaceOp: 'append', sourceEventSeqs: [0] })
  rejected.push('assistant 带 sourceEventSeqs 未被拒绝')
} catch (error) {
  check('负例: assistant/message + sourceEventSeqs 被拒绝', true, error.message.slice(0, 80))
}
try {
  child.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: 'x' }], isError: false }),
    error: { name: 'E', code: 'X' },
  }, { surfaceOp: 'append' })
  rejected.push('tool/result error 与 isError=false 未被拒绝')
} catch (error) {
  check('负例: tool/result error + isError=false 被拒绝', true, error.message.slice(0, 80))
}
// 注意:live append 不校验 message 形状(只查 JSON 可序列化 + surface 元数据 +
// request-header/tool-error 规则);message 形状校验发生在存储读取边界。下面用
// 一个独立会话演示:坏 message 能 append + flush,但"重启"读取时被判为损坏。
const badId = SessionId(randomUUID())
const badData = await sessionData.create(badId, { cwd: CWD })
const bad = sessions.prepare(badData, { mode: 'create' })
sessions.enter(bad)
sessions.announce(bad)
let badAppendThrew = false
try {
  bad.append('user/message', { turn: 1, step: 1 }, { surfaceOp: 'append' })
} catch {
  badAppendThrew = true
}
check('发现: 缺 message 的 user/message 在 append 时未被拒绝(append 路径宽松)',
  !badAppendThrew, `seq=${bad.seq}`)
await sessions.flush(bad)
let badReadCorrupt = false
try {
  await sessionData.open(badId, { mode: 'read' })
} catch (error) {
  badReadCorrupt = /corrupt/i.test(String(error))
}
check('发现: 坏 message 在重启读取时被拒绝(读取路径严格)', badReadCorrupt)

// -- Phase E: flush 落盘 + 模拟停机 --
await sessions.flush(parent)
await sessions.flush(child)
await sessions.flush(plain)
check('sessions.flush 完成', true)

// 落盘位置:<root>/<projectKey(cwd)>/<encodedId>/session.v4.jsonl(生产为 .zstd)
// lib 只导出 apply/Config,这里递归扫描找到子会话的 JSONL 文件
function walk(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) walk(p, acc)
    else if (p.endsWith('.jsonl')) acc.push(p)
  }
  return acc
}
const jsonlFiles = walk(join(workRoot, 'sessions'))
console.log(`落盘 JSONL 文件(${jsonlFiles.length} 个): ${jsonlFiles.map((f) => f.replace(workRoot, '<root>')).join(', ')}`)
const childJsonl = jsonlFiles.find((f) => readFileSync(f, 'utf8').includes(`"id":"${childId}"`))
check('子会话落盘文件存在', childJsonl !== undefined, childJsonl?.replace(workRoot, '<root>'))
if (childJsonl) {
  const lines = readFileSync(childJsonl, 'utf8').trim().split('\n')
  check('JSONL 事件行数 >= 持久化事件数', lines.length - 1 >= child.seq - 1, `行数=${lines.length}`)
  console.log(`首行(header): ${lines[0].slice(0, 140)}`)
  console.log(`末行事件: ${lines.at(-1).slice(0, 120)}`)
}

await ctx.fiber.dispose()
console.log('第一个 Context 已销毁(模拟宿主停机)')

// -- Phase F: 全新 Context 读回(模拟重启) --
ctx = await boot(workRoot)
const { sessionData: sd2, sessions: ss2 } = ctx
const readData = await sd2.open(childId, { mode: 'read' })
check('重启后 read 模式 open', readData.header.id === childId, `origin=${readData.header.origin}, parent=${readData.header.parentSession}`)
check('read 事件数', readData.snapshotEvents().length === child.seq, `${readData.snapshotEvents().length} === ${child.seq}`)

const writeData = await sd2.open(childId, { mode: 'write' })
const restored = ss2.prepare(writeData, { mode: 'restore' })
ss2.enter(restored)
ss2.announce(restored)
const restoredMessages = restored.deriveMessages()
check('重启后 deriveMessages 一致',
  restoredMessages.map((m) => m.role).join(',') === childMessages.map((m) => m.role).join(','),
  restoredMessages.map((m) => m.role).join(','))
check('重启后 surface 节点数一致', restored.surface.nodes.length === child.surface.nodes.length)
const restoredHeader = restored.requestHeader()
check('重启后 requestHeader 一致', restoredHeader?.config?.model === MODEL)

const parentRead = await sd2.open(parentId, { mode: 'read' })
const catalogEvent = parentRead.snapshotEvents().find((e) => e.type === 'subagent/catalog')
check('重启后父会话 catalog 事件读回', catalogEvent?.data?.childId === childId, `mode=${catalogEvent?.data?.mode}`)

const plainRead = await sd2.open(plainId, { mode: 'read' })
check('重启后普通镜像可读', plainRead.snapshotEvents().length === plain.seq)
await ctx.fiber.dispose()

// -- 清理 --
rmSync(workRoot, { recursive: true, force: true })
console.log(`临时目录已清理: ${workRoot}`)

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0 || rejected.length > 0) {
  if (rejected.length > 0) console.log(`未拒绝的负例: ${rejected.join('; ')}`)
  process.exit(1)
}
