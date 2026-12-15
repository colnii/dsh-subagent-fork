# spike 报告:把 Qoder 子代理运行镜像为只读 DSH 会话(issue #6)

- 日期: 2026-12-15
- 环境: DSH 0.3.0-rc.2(`/home/lumber/.nvm/versions/node/v24.24.0/lib/node_modules/@deepseek-ai/dsh/`)、Node v24.24.0
- 实验脚本: `spike/mirror-session.mjs`(运行结果见文末)
- 未改任何插件运行时文件;脚本全程使用临时目录,未触碰真实 `~/.dsh`。

## 1. 结论

**可行,风险可控。** 在**没有 live agent** 的宿主插件里,仅凭 `ctx.sessionData` + `ctx.sessions`(jsonl 持久化后端)就能创建一条会话、写入完整事件日志、落盘到 `~/.dsh/sessions`,重启后能被历史读取路径(read 模式)打开并正确 `deriveMessages()`。实验 23/23 通过。

核心链路(实测,详见 `spike/mirror-session.mjs`):

```js
// 1) 创建持久化数据(header 落盘)
const data = await ctx.sessionData.create(id, {
  cwd,                     // 绝对路径,必须存在
  origin: 'subagent',      // 子代理形态;省略则出现在主会话列表
  parentSession: parentId, // 父会话 id(origin=subagent 时建议给)
  delegationDepth: 1,
})
// 2) prepare → enter → announce(announce 完成后才允许 append)
const session = ctx.sessions.prepare(data, { mode: 'create' })
const detach = ctx.sessions.enter(session)   // 放进 ctx.effect 持有,卸载时 detach()
ctx.sessions.announce(session)
// 3) 追加事件(元组数组一次提交一批)
session.append([ ['turn/start', { turn: 1 }], ['user/message', userMsg, { surfaceOp: 'append' }], ... ])
// 4) 落盘 + 收尾
await ctx.sessions.flush(session)
detach()   // → session/disposed,持久化句柄关闭
```

- `ctx.sessions` 由 `dsh-session-store` 提供(名字 `sessions`),`ctx.sessionData` 由 `dsh-session-data-persisted` 提供(名字 `sessionData`),持久化由 `dsh-session-persistence-jsonl` 提供(root = `dshHomePath('sessions')`,见 `dsh-base/cordis.patch.yml`)。
- `SessionStore` 本身不要求 Agent。`session/created` 的监听者只有 `dsh-api-session-controller`(发 `api-session/added` 给 web,纯无害)、投影缓存、遥测;`dsh-agent` 不直接监听。**插件创建的会话不会被任何组件拒绝。**
- 持久化写入不依赖 agent 生命周期:jsonl 后端通过 `session/event` 监听器按 session id 路由到该 id 的写句柄(`persistence.create` 时注册),`session/flush` 时 drain。`dsh-session-store` 里 "published outside that lifecycle persists nothing" 的注释指的是**没有经 `ctx.sessionData` 创建**(无写句柄)的裸 Session;走 `ctx.sessionData.create` 就一定有句柄。

## 2. 事件最小合法形状(字段清单)

信封由 `Session.append` 自动补全(`seq` 从 0 连续、`time` 取当前毫秒),插件只提供 `[type, data, surfaceOpts?]` 元组。所有 data 必须可无损 JSON 序列化。

### 2.1 header(经 `sessionData.create(id, meta)`)

| 字段 | 必填 | 说明 |
|---|---|---|
| `version` | 自动 | 恒为 4 |
| `id` | 自动 | `SessionId(UUID)` |
| `createdAt` | 自动 | 毫秒时间戳 |
| `cwd` | 建议 | 绝对路径;决定落盘目录 `sessions/<projectKey(cwd)>/` |
| `origin` | 可选 | `'subagent'` 才会出现在父会话的子代理面板;省略则进主会话列表 |
| `parentSession` | 可选 | 父会话 `SessionId`;`origin='subagent'` 时子代理地址校验要求它 |
| `delegationDepth` | 可选 | 建议 `父 depth + 1` |
| `isSeeded` | 自动 false | |

### 2.2 事件序列(模板顺序)

```
turn/start    { turn }                                             // turn 从 1 开始
step/start    { turn, step }
request/header{ header: { config: { provider, model, ... } }, reason: 'initial' }
              // config.provider/model 非空必填(读取边界校验)
system/message{ turn, step, message: SystemMessage } + { surfaceOp: 'append' }   // 可选
user/message  UserMessage + { surfaceOp: 'append' }
assistant/message { turn, step, message, stream, usage? } + { surfaceOp: 'append' }
tool/call     { turn, step, callId, name, arguments }               // 无 surfaceOp
tool/result   { turn, step, message, error?, meta? } + { surfaceOp: 'append' }
…(多轮 tool/assistant 重复)…
step/end      { turn, step }
turn/end      { turn, reason: { kind: 'completed' } }               // 或 aborted/error/…
subagent/descriptor { version: 3, mode: 'one-shot'|'continuable', provider, label }  // 子代理形态必加
```

**硬性约束(实验踩到的坑):**

1. **生命周期嵌套**:物理 v4 格式扫描器要求 `assistant/message`、`tool/call`、`tool/result` 必须处于**打开的 turn + step** 内(`turn/start` → `step/start` → … → `step/end` → `turn/end`)。缺 `step/start` 的会话 append/flush 都成功,但重启读取时报 `corrupt: assistant/message does not match an open turn and step`。
2. **surfaceOp**:五个 surface 类型(`system/developer/user/assistant/message`、`tool/result`)必须带 `surfaceOp: 'append'`;`assistant/message` **禁止** `sourceEventSeqs`(它内嵌 stream,append 时即被拒绝,实测)。非 surface 类型带 surface 元数据也会被拒。
3. **append 宽松 / 读取严格(重要)**:append 路径只校验 JSON 可序列化、surface 元数据、request-header 与 tool-error 一致性;**message 形状校验发生在存储读取边界**(v4 codec + `adoptSessionEvent`)。实验证实:缺 message 的 `user/message` 能 append 能落盘,但重启读取判 corrupt。→ 插件必须自己保证 message 合法,直接用 `dsh-llm` 的 `createUserMessage/createAssistantMessage/createSystemMessage/createToolResultMessage` 构造。
4. `tool/result` 的 `error` 字段只允许在 `message.isError === true` 时存在;`message.toolCallId` 必须等于 `message.source.callId`(工具配对)。`tool/call` 的 `arguments` 是模型原始 JSON 字符串(不解析)。

### 2.3 消息与 compact stream 形状

```js
// UserMessage: { id, role:'user', content: ContentBlock[], source: { kind: <非空字符串>, ... } }
// AssistantMessage: { id, role:'assistant', content, source: { kind:'model', provider, model } }
//   content 里的工具调用块: { type:'tool-call', id: callId, name, arguments }
// ToolResultMessage: { id, role:'tool', content, source: { kind:'tool', callId }, toolCallId, isError? }
// SystemMessage: { id, role:'system', content, source: { kind:'system-prompt' } }
```

assistant/message 的 `stream: AssistantStreamRecord[]` 最小可用形态(compact):

```js
// 文本
{ type: 'text-chunks', time0: Date.now(), index: 0, dt: [], texts: ['文本'] }
// 工具调用(与 tool/call 事件 callId 一致)
{ type: 'tool-call-chunks', time0, index: 0, dt: [], id: callId, name: 'Bash', args: ['{"command":"..."}'] }
// 原始块(block-start/end、usage、finish 等)
{ type: 'chunk', time, chunk }
// 注意: dt 长度 = 成员数 - 1(单成员就是 [])
```

### 2.4 deriveMessages / Trajectory 渲染需求

- `deriveMessages()` 只由 surface 节点推导:五个 surface 事件各贡献一条消息(system/developer/assistant 空 content 推导为 null);`turn/step/request/header/tool-call/descriptor` 不参与模型历史。
- Chat 页走 API history:分页以 `user/message`+`assistant/message` 计数,原始事件直接发给前端由 `dsh-client-ui-conversation` 重建消息。
- Trajectory 页(`dsh-client-ui-trajectory`)消费同一事件日志:turn/step 边界做分组与时长,`assistant/message.stream` 提供逐 token 时间线,`tool/call`+`tool/result` 成工具行,`request/header` 提供 prompt 详情。**只要按 2.2 写全,两页都有数据可渲染。**

## 3. 持久化、重启、父会话 catalog

### 3.1 落盘位置

`<root>/<projectKey(cwd)>/<encodeSegment(id)>/session.v4.jsonl`(生产默认 zstd 压缩为 `session.v4.jsonl.zstd`;root = `~/.dsh/sessions`)。实验以 `compression:'none'` 验证了 15 行 JSONL(1 header 行 + 14 事件行),内容与内存事件一致。

### 3.2 重启后能否被历史打开 —— 能

- 历史页(只读)路径:`sessionQuery` observation → `sessionData.open(id, { mode: 'read' })`,**不依赖 live store**,只要文件在且校验通过即可。实验:全新 Context 读回事件数、header、`requestHeader()`、`deriveMessages()` 全部与重启前一致。
- resume 路径:`open(id, { mode: 'write' })` + `prepare(data, { mode: 'restore' })` + enter/announce 也可用(实验验证)。
- 注意:写回模式打开会加写租约(`session.lock`),与 agent-loop 的 resume 可能竞争;镜像会话是只读的,正常不会与谁竞争。

### 3.3 父会话 `subagent/catalog` —— 插件可写

- 事件 `subagent/catalog` 已在 `KNOWN_SESSION_EVENT_TYPES`(v3 物理格式认识),插件对 live 父会话直接 `parent.append('subagent/catalog', {...})` 即可(实验验证,重启后读回一致)。
- v3 payload:`{ version: 3, childId, childCreatedAt, mode, label?, name }`,`name` 需匹配 `/^[a-z][a-z0-9-]{0,31}$/`、≠ `lead`、兄弟间唯一。
- **mode 语义(决策点)**:
  - `'external'`:记录一次"无本地子会话"的执行。UI 里该行不可点击(`dsh-client-ui-subagent/SubagentCatalog.tsx` 对 external 行 `tabIndex=-1`/`aria-disabled`),**打不开 Chat/Trajectory**——只满足"父面板有条记录"。
  - `'continuable'`(v3 catalog 只有 continuable/external 两种;one-shot 只在 v0/v1):指向本地子会话,行可点击。子会话必须满足:header `origin:'subagent'` + `parentSession` + 日志内有合法 `subagent/descriptor` 事件(实验用 dsh-subagent 自带的 `foldSubagentDescriptor` 解析通过),否则打开时 `validateAddress` 报 `subagent/descriptor is unavailable`。**风险**:'continuable' 标签暗示可恢复,UI 可能露出"继续"入口,但镜像会话没有可驱动的 Agent(点击继续会走 resume 流程并失败)——#7 需确认 UI 对 one-shot/continuable 的"继续"入口行为,或接受此入口对镜像不可用。
  - 备选(最省事):镜像成**普通会话**(header 无 origin)→ 直接出现在主会话列表,可打开 Chat/Trajectory;代价是与父会话无面板级父子关联(可保留 catalog 'external' 条目作为记录 + 一个普通会话作为可读镜像,两者并存)。
- 写入时机限制:只能在父会话 live 时 append catalog(store 内);父会话已随 agent 关闭时无法追加(需 open write + prepare restore 补写,与 agent-loop resume 有租约竞争风险)。fork 插件在运行期间写即可;重启补建镜像会话时(父会话不在 store),catalog 补写要谨慎或跳过。

## 4. 实验脚本与运行结果

`spike/mirror-session.mjs` —— 自包含 ESM,按绝对路径导入 DSH 安装树内包(`DSH_INSTALL_ROOT` 可覆盖),用 `mkdtemp` 建临时 root,跑完自动清理。运行:

```sh
node spike/mirror-session.mjs   # 23/23 通过,exit 0
```

覆盖:父/子/普通三种会话创建与批量 append;deriveMessages/requestHeader/toolCallId 配对;`foldSubagentDescriptor` 解析;两个 append 负例(assistant+sourceEventSeqs、tool/result error 不一致)确实被拒;两个"append 宽松→读取严格"的不对称发现;flush 落盘文件核对;销毁 Context 后新 Context read/write 两种模式读回一致性。

## 5. 未验证部分(真实 UI)

- **没有启动真实 DSH 服务/UI 做点击验证。** 原因:(a) 约束要求不碰真实 `~/.dsh`(起 DSH 会读写真实 home,包括登录态、真实会话目录);(b) web UI 需要账号/凭据与前端构建产物。**没有尝试绕过这两点。**
- 因此以下结论是**源码级核对 + 数据层实测**,不是 UI 实测:
  - Chat 页能渲染:API history 端点把会话原始事件直接发给前端(`api-session-controller/history.ts` 的 `paginate`/`pageRecords`),前端 `dsh-client-ui-conversation` 重建消息;我们的数据层验证保证事件可通过读取校验。
  - Trajectory 页能渲染:见 2.4,轨迹投影消费的事件我们全部写全。
  - 子代理面板可点击打开:依赖三件事——catalog 行(写入已验证)、子会话 header origin/parent(已验证)、descriptor 投影(`foldSubagentDescriptor` 解析已验证);但 `sessionProjections` 注册表 + `validateAddress` 全链路和真实点击未在真实服务里跑。
  - `session/created` 触发 `api-session/added` 后 UI 列表的即时刷新未实测(代码路径明确)。

## 6. 风险清单

1. **append 宽松 / 读取严格**:message 形状错误当时不报错,重启后整条会话判 corrupt 打不开。→ 实现时统一走 `dsh-llm` 的 `create*` 构造器 + 单测覆盖重启读回。
2. **生命周期嵌套**:漏 step/turn 边界同样导致重启读取 corrupt(实验踩到)。
3. **catalog/descriptor 模式语义**:v3 catalog 只有 `continuable`/`external`;`continuable` 暗示可恢复但镜像不可恢复(无 Agent);`external` 打不开会话。需要与 #7 确定产品形态(见下)。
4. **catalog 只能在父会话 live 时写**;重启补建镜像时父会话大概率不在 store。
5. **Qoder CLI 事件流 → DSH 事件的映射损耗**:CLI 的 NDJSON 事件粒度与 DSH 的 turn/step/tool 模型不同,需要约定映射(一个 CLI 运行 = 一个 turn;CLI 的 tool 调用可按 name 聚合为 tool/call+tool/result)。这是 #7 的主要工作量,不是本次 spike 范围。
6. **id/时间戳**:message.id 用 UUID;stream 时间戳用真实毫秒(便于 Trajectory 时长展示)。
7. 插件运行时依赖:fork 已有 `dsh-session`、`dsh-llm` peerDependency;`ctx.sessionData`/`ctx.sessions` 走服务注入,无需新增运行时依赖。TS 层面 `SessionStore.prepare` 的类型来自 `dsh-session-data` 模块增强,可在 devDependencies 加 `dsh-session-data`(纯类型)。

## 7. 下一步实现建议(#7/#8 输入)

1. **产品形态决策**(#7 先做):三选一
   - A. 子代理面板形态:`origin='subagent'` + catalog `'continuable'` + descriptor `'one-shot'`(接受"继续"入口不可用/或确认 UI 对 one-shot 不显示继续);
   - B. 主列表形态:普通会话(origin 缺省),另加 catalog `'external'` 条目作为父面板记录;
   - C. 两者并存(实验已验证两者都能持久化+重启读回)。
2. **实现位置**:在 `QoderJsonRun` 收敛时(与现有 `foldRunLog` 同一位置)把已解析的 CLI 事件折叠成 DSH 事件批次;运行结束 flush + detach。重启补建:在 `resumePersistedRuns` 里,对 ledger 中已终态且未建镜像的运行,直接走 `sessionData.create` + 一次性 append 全部事件 + flush(父 catalog 补写仅在父会话 live 时做)。
3. **映射约定**:CLI `run_start` → `turn/start`+`step/start`+`request/header`(reason 'initial',config 用 CLI 模型名);CLI user 输入 → `user/message`(source 用 `{ kind:'user' }`);CLI assistant 文本 → `assistant/message`(text-chunks stream);CLI tool 调用(带 id)→ `tool/call` + `tool/result`(isError 按 CLI 错误标记);`run_end` → `step/end`+`turn/end`(completed/error)。
4. **验证**:单测复用 `spike/mirror-session.mjs` 的模式(临时 root、重启读回、deriveMessages 断言);条件允许时在真实 DSH 里点开一次 Chat + Trajectory 作为最终验收。
