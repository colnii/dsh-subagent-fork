> **这是 [1373700184/dsh-subagent](https://github.com/1373700184/dsh-subagent) 的分支**，由 [colnii/dsh-subagent-fork](https://github.com/colnii/dsh-subagent-fork) 维护。
> 相对上游增加了：agent 可调用的 `qoder_stop` 取消工具、取消时清理整个进程组、插件重载时重复补发旧完成通知的修复、委派工具按次指定模型/思考档与 `list_models_<后端>` 模型清单工具。
> 精确差异与升级步骤见 [FORK.md](./FORK.md)。

# dsh-subagent

把外部 CLI 子代理(Qoder、QoderCN、Codex、Claude、OpenCode、Pi、CodeBuddy,可继续扩展)注册成 dsh(DeepSeek Harness)的**子代理提供方**,让父 agent 通过委派工具把任务交给这些 CLI 跑,消耗各自的订阅/API 额度。

每个后端都是**一次性执行**:插件 spawn CLI 子进程,提示词经 stdin 送入,读取各自的 JSON 事件流(`qoder-json` / `claude-json` / `codex-json` / `codebuddy-json` / `opencode-json` / `pi-json` 驱动),收敛到最终结果。子代理**看不到父会话上下文**,所以委派任务里要自带完整上下文。

## 安装

```sh
dsh plugin --profile web add github:colnii/dsh-subagent-fork
```

装好后插件的 `cordis.patch.yml` 会向 profile 树插入提供方 `dsh-subagent` 和 Agent 预设;委派工具、斜杠指令随**已启用的后端**动态挂载(启用几个后端就有几个工具/指令)。重启 dsh 生效。

前置条件:对应 CLI 已安装且已登录——`qodercli`(`~/.qoder/bin/qodercli/`)、`qoderclicn`(`~/.qoder-cn/bin/qoderclicn/`)、`codex`(npm 全局)、`claude`(npm 全局,沿用 `~/.claude/settings.json` 的模型/网关配置;设置页的模型列表也从这里读取)、`opencode`(`~/.opencode/bin/`)、`pi`(`~/.pi/agent/`,优先通过 node 直接启动受管安装的 CLI,避免 Windows 弹终端窗口)、`codebuddy`(npm 全局 `@tencent-ai/codebuddy-code`,通过 node 启动)。上述目录都找不到时,会按 PATH 搜索命令名(`qodercli` / `qoderclicn` / `opencode` / `pi` / `codebuddy` / `codex` / `claude`);CLI 路径里填裸命令名也会走 PATH。

## 使用

在 dsh 会话里让父 agent 调用工具即可,例如:

```
用 qoder 子代理:在这个仓库里找出所有 TODO 注释并汇总
```

父 agent 会调用 `subagent_qoder` 工具,插件 spawn `qodercli -p ...` 并返回子代理的最终文本。`subagent_qodercn` 走国内版 CLI。工具名默认是 `subagent_<后端名>`(与官方 `subagent_codex` 一致),可在配置里用 `toolName` 覆盖。

委派工具支持**按次指定模型/思考档**:可选的 `model` 与 `reasoning_effort` 参数会覆盖该后端的配置值(`qodercli --model ... --reasoning-effort ...`),显式给 `model` 时只跑该模型、不走配置的模型回退链。每个已启用后端还有一个 `list_models_<后端名>` 工具(如 `list_models_qoder`),列出该账号当前可用模型(5 分钟缓存,CLI 不可用时返回可诊断错误),供 agent 选模型。

### 斜杠指令

输入框里直接敲:

```
/sub_qoder 统计当前目录每个顶层目录的文件数并汇总
/sub_qodercn 把 README 翻成英文
/sub_codex 检查这个仓库最近的改动
```

所有委派指令统一使用 `sub_` 前缀(`/sub_<后端名>`),查进度用 `/sub_agent_status`。指令是**快捷方式**:把任务作为消息交给当前会话,由 agent 调用对应工具发起委派——所以实时进度面板、扣费显示、完成通知与普通工具调用完全一致。指令名跟随 `providers` 配置自动注册。

### 模型故障转移(免费模型排队也不怕)

设置页的"模型顺序"是一个**有序多选链**:按顺序尝试,某个模型超过"单模型等待"(默认 90 秒,0 关闭)没有任何输出就杀掉换下一个;整条链共用"允许等待"预算(默认 300 秒),全部模型都失败或预算耗尽时,插件直接把失败结论(含每个模型的尝试记录)通过完成通知上报主任务。工具行与事件流会记录每次切换,`sub_agent_status` 也能看到。

### 崩溃恢复(重启后续上子代理)

子代理进程以 **detached + 输出落盘** 方式启动,不依赖 dsh 的管道:

- dsh 崩溃不会打断正在跑的 CLI,也不会丢日志(`$DSH_HOME/storages/dsh-subagent/runs/`)
- Windows 下 CLI 通过隐藏控制台包装启动:子代理执行的 shell 命令不会弹黑框,同时保持 detached 的崩溃存活能力
- dsh 重启后插件自动重新接管:恢复运行记录与完整过程;仍在跑的继续跟踪,已在停机期间完成的直接补全状态
- 父会话在线时会收到迟到的完成通知(含结果摘要),同一结果只通知一次;用 `/sub_agent_status` 可随时查看

### 进度随时可查(像本地子任务)

- **对话内实时面板**:委派工具行显示状态徽章(运行中/已完成/出错)、计时、子代理动作流(思考 ◎、工具调用 ⚙、输出 ▸),点击展开完整过程,运行中每 2 秒刷新;结束后面板给出对应 CLI 的续接命令(如 `qodercli --resume <id>`、`codex resume <id>`、`claude --resume <id>`),可回看/继续该子会话。
- **父 agent 查询工具 `sub_agent_status`**:随时可查任意委派的进度——省略 `run_id` 列出最近运行及最新动作,传 `run_id`(`started subagent <id>` 里的那个)返回事件转录。
- **斜杠指令 `/sub_agent_status`**:直接在输入框查进度,结果立即回显(不经过模型)——`/sub_agent_status` 列出最近运行,`/sub_agent_status <run_id>` 查看某次运行的详细事件。
- **卡住自动提醒**:子代理超过设定时间(默认 90 秒,设置页"卡住提醒"可调,0 关闭)没有任何输出时,插件会主动唤醒父 agent 并送去一条警戒通知(含运行 id 与建议动作),同时工具行显示红色的"静默 Ns"、事件流记录 `no output ... — warned the parent`。免费模型排队、网络断了、CLI 挂住都不会再让主任务无限干等。

## Agent 预设:自由子代理

安装插件即注册一个 **"自由子代理"** Agent 预设(设置 → Agent 预设)。选它开会话后,dsh 本地模型扮演**子代理指挥官**:

- 规划任务、拆成可独立验收的子任务
- 按设置中的调度模式(优先启动 / 平均分配)把子任务分派给 `qoder` / `qodercn` / `codex` / `claude` / `opencode` / `pi` / `codebuddy`(独立任务并行、有依赖的串行),并遵守每个后端的并发上限
- 用 `sub_agent_status` 随时查进度,静默/失败时换模型或改派
- 汇总产出、独立核验关键结论,再向用户汇报分工与风险

预设沿用标准模式的全部工具(fs/终端/todo/计划/压缩/网页等),只替换了 persona 与工作流。

## 设置页

web 版 dsh 的 **设置 → 自由子代理** 页面可以直接:

- 检测每个后端 CLI 是否存在、版本号、模型列表(走 `/api/qoder-subagent/probe`,5 分钟缓存,可手动刷新)
- 切换默认模型、思考程度、上下文大小、权限模式、超时、CLI 路径(插件按各 CLI 的参数差异自动转换)
- 设置全局调度模式(优先启动 / 平均分配)、每个后端的并发上限,并用卡片上的 ↑↓ 调整优先顺序
- 并发上限由插件强制执行,并在同一台机器的所有 dsh 任务/进程间共享(web、headless、并行任务共用一份槽位):优先模式下满了会自动转给下一个后端,全部满才等待;平均模式自动选择当前任务最少的后端。槽位以临时目录里的锁文件保存,宿主崩溃后按 pid 与心跳自动回收,遗留运行仍占位,状态/工具行会显示实际执行的后端
- CLI 有新版本时卡片显示“更新 CLI vX”:Qoder/QoderCN 用 `update --check` 检测,Codex/Claude/CodeBuddy/Pi 查 npm 最新版;有运行中的子代理时会拒绝更新
- 进入设置页会并行检测所有已启用后端,切换标签页复用检测结果,不再逐个等待
- 模型额度倍率只展示能从本机读到的真实值:CodeBuddy 读 CLI 自己同步的模型目录(`~/.codebuddy/local_storage/*.info` 里的 `credits` 字段),与 CLI 选择器一致;Qoder/QoderCN 的倍率由服务端下发且本地缓存加密,插件不再展示内置快照

写回即生效(host 配置热更新),无需改 YAML。

## 配置

在 profile 里覆盖 `dsh-subagent` 节点的 `config`(`providers` 数组,每项一个后端):

| 字段 | 默认 | 说明 |
|---|---|---|
| `name` | 必填 | 提供方名,须与 patch 里 `dsh-tool-subagent` 的 `provider` 一致 |
| `driver` | `qoder-json` | 传输驱动:`qoder-json` / `claude-json` / `codex-json` / `codebuddy-json` / `opencode-json` / `pi-json` |
| `binary` | 自动探测 | CLI 绝对路径或 PATH 中的命令名;内置后端可省略 |
| `permissionMode` | `bypass_permissions` | headless 无法弹权限确认,故默认放行 |
| `model` | 沿用 CLI 默认 | 强制模型 id;留空用 CLI 默认(如免费模型);委派工具的 `model` 参数可单次覆盖 |
| `reasoningEffort` | `auto` | `auto/none/low/medium/high/xhigh/max/ultracode`;委派工具的 `reasoning_effort` 参数可单次覆盖 |
| `contextWindow` | CLI 默认 | 正整数 token 数 |
| `timeoutSeconds` | 无上限 | 单次委派墙钟上限 |
| `extraArgs` | `[]` | 追加的 CLI 参数 |
| `maxConcurrency` | `2` | 同时最多执行几个该后端子代理;同一台机器的所有 dsh 任务共享该上限,超出后排队 |
| `mirrorSessions` | `true` | 每次运行结束后把它镜像成一个只读的 DSH 历史会话(出现在主会话列表);`false` 关闭 |

默认 `providers` 包含全部内置后端;实际启用哪些由 profile 的 `providers` 列表决定。全局字段 `scheduleMode` 控制调度:`priority`(从所调用的后端开始,按 `providers` 顺序自动溢出到下一个有空位的后端)或 `balanced`(插件自动选择当前任务最少者)。调度在插件层完成,工具名只是入口;状态与工具行会显示实际执行的后端。

## 加更多后端

1. 在设置页顶部的“选择要启用的后端…”下拉里选内置后端,或选“添加自定义后端…”填写名称 / 驱动 / CLI 路径。
2. 工具的挂载、斜杠指令和 Agent 预设里的后端说明会自动跟随已启用列表,无需改 YAML。
3. 若该 CLI 不是现有协议,再实现一个新 `driver` 并在 `DRIVERS` 里注册。
4. Windows 下自定义后端优先指向原生 `.exe`;npm 的 `.cmd` 包装脚本在后台分离启动时可能没有输出。

## 与官方 Codex / Claude 子智能体 bundle 的差异

本插件与官方 `@deepseek-ai/dsh-subagent-codex` / `-claude-code` 采用同一架构（provider + bundle patch），差异只在以下几点：

- **委派工具自注册**：官方 bundle 用 `dsh-tool-subagent` 实例暴露工具，本 fork 改为插件内自注册（参数与输出形状对齐旧工具），从而支持按次 `model`/`reasoning_effort` 与 `list_models_<后端>` 清单工具；不使用官方的 Host 模型选择授权（外部 CLI 没有 in-process LLM provider，走官方 preflight 会 NO_ADAPTER）。

- **工具名**：`subagent_qoder` / `subagent_qodercn`（默认 `subagent_<provider>`，可用 `toolName` 覆盖），与官方 `subagent_codex` 一致；斜杠指令仍是 `/sub_<provider>`。
- **后端管理**：一个插件管理多个 CLI 后端（qoder/qodercn/opencode/pi/codebuddy/codex/claude），工具和指令随 `providers` 配置动态挂载；官方每个 CLI 一个独立 bundle。
- **额外的可观测 / 控制能力**（官方 bundle 没有）：`sub_agent_status` 查进度、`qoder_stop` 取消运行（含排队中的委派）、运行账本落盘与重启恢复、排队位置显示。
- **设置页**：本插件自带「设置 → 自由子代理」页（每后端模型/思考档/并发/CLI 路径）；官方的全局「Plugins → Subagent」页负责递归深度、并发上限、模型选择授权，两者并存。
- **权限默认**：无头模式下 `permissionMode` 默认 `bypass_permissions`（Qoder CLI 实测：`default`/`dont_ask` 会拒绝工具调用，`accept_edits` 只允许编辑、Bash 被拒，`auto` 与 `bypass_permissions` 才全放行）；需要收紧时在配置里改，见 FORK.md。
- **界面形态**：与官方一样，外部 CLI 运行在原生子代理目录里是 `external` 叶子、不可点击；运行列表由本仓库配套的看板页展示（不在此包内）。
- **本地化**：client 半是手写 ESM、无构建步骤，中英文案内联在 `lib/client.js`，没有独立的 `locale/*.json`。
- **DSH 版本**：当前 peer 范围 `>=0.2.1-rc.2 <0.4.0`，已在 0.3.0-rc.2 上验证。

精确到代码的改动见 [FORK.md](./FORK.md)。

## 限制

- 一次性执行:不支持续话、结构化输出;官方的 Host 级 model-selection 授权不走(外部 CLI 无 in-process provider),但委派工具支持按次 `model`/`reasoning_effort` 参数。
- 子代理不继承父上下文,委派任务需自带上下文。
