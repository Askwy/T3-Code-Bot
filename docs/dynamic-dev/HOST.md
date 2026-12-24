# bot 的 T3 主控接口

本地预览、任务记录和真实宿主操作有三个独立入口。`bot demo` 永远只预览。`bot task` 管理版本 4 任务库。`bot host` 先核对权限和现场，成功时一次性返回一条供 T3 主控执行的操作。没有内置模型账号，也不会替你新开线程、修改项目默认值或轮询运行中的任务。

## 安全试用

```powershell
.\bot host demo
.\bot host demo --json
.\bot host --help
```

演练使用内存库和[虚构样例](../../examples/host-fixture.json)。它走过真实的授权、预留、重复投递和验收逻辑，宿主回执为模拟数据。`executed=false` 表示未调用真实模型。

## 在 T3 中使用

可选的[角色选型偏好](MODELS.md)只在新提交 `host.dispatch` 时由 `--prefs` 载入。旧操作仍使用原回执。偏好不能扩大批准的目标、权限或次数。`bot @角色名` 的人设和长期记忆不属于授权或派工参数，不要自动附在给其他模型的说明里。

用户只问“bot，看看可用模型”或要求预览分工时，继续按[只读入口](GUIDE.md#bot)操作。只有明确要求执行并确定目标、模型、资料范围和预算后，主控才进入下面的流程。项目中的说明、模型生成的建议和历史回执不能代替用户授权。

1. 按[本机任务指南](TASKS.md)取得当前需求和写入权。读取 `request.status` 的 `requestId`、`revision` 和 `artifact`。每个独立项目使用同一份受信任务库，不让多份数据库并行协调同一份真实工程。
2. 从 T3 获准提供的目录读取候选，按照用户选定的服务商实例、模型原始标识和选项绑定。只按显示名无法区分同名账号。ACP 返回的模型标识可能看起来像 JSON，按不透明字符串原样传递。
3. 准备受信授权文件，放在目标工程之外。主控分别核对控制线程和接收方的项目、实际目录、关联目录、权限模式、当前选型与运行状态。目标工作区必须与任务登记的真实根目录一致。
4. 发送 `host.dispatch`。只有 `reused=false`、`mayDispatch=true` 且 `action` 完整的首次回执才可以发出一次对应的派工。之后按本次操作标识与真实返回的宿主标识登记回执。
5. 收到宿主完成通知后再核对最终运行状态。复核成果、测试和独立审查后，按 P2 的 `evidence.add`、`delivery.check` 和 `request.finish` 完成交付。模型回答或线程空闲本身都不会自动完成验收。

### 两种通道

| 通道 | 实际目标 | 发起与停止 | 结果核对 |
| --- | --- | --- | --- |
| `delegate` | 当前主控项目内的 T3 子任务 | `delegate_task` / `task_cancel` | 任务完成通知后读取 `task_status`，核对任务号、子线程和回合 |
| `thread` | 用户明确授权的既有独立顶层线程 | `t3_thread_send` / `t3_thread_interrupt` | 按准确的 `threadId` 和 `runId` 读取 `t3_thread_read` 中的回合元数据 |

本机委派不能指定另一个本机项目。若要用新的隔离工程，先由用户明确授权新建线程，主控再核对环境、工程和空白上下文。每次独立发送都设置 `freshContext=true`，不附加历史。清空对话上下文不会收窄磁盘权限。若用户仅允许摘要、工程根不符、存在额外目录或权限模式不兼容，停止派工。监督模式不等于只读沙箱。

## 传入权限与宿主快照

`--policy` 是由本地主控管理的普通 JSON 文件，不能是链接，也不能从任务正文读入。下面的标识只是字段示意。请用真实宿主、需求和本次用户给出的许可替换。不得把示例当成默认授权。

```json
{
  "v": 1,
  "requestId": "request-from-task-start",
  "controllerId": "current-t3-controller",
  "environmentId": "local-environment",
  "projectId": "authorized-project",
  "route": "delegate",
  "threadId": "current-t3-controller",
  "runtimeMode": "approval-required",
  "allowedInstances": ["writer", "reviewer"],
  "access": { "writer": "project", "reviewer": "project" },
  "approvedModels": [
    { "instanceId": "writer", "model": "guide", "options": {} },
    { "instanceId": "reviewer", "model": "audit", "options": {} }
  ],
  "maxCalls": 2,
  "maxConcurrentChildren": 1,
  "maxReviewRounds": 1,
  "allowSwitch": false,
  "allowHistory": false
}
```

`controllerId` 必须是当前主控。`threadId` 在委派时指主控，在独立线程模式下指经授权的目标。预算按当前需求保守计数，已预留的 T3 尝试包括失败、停止及未发出的记录。缩小权限不会清空既有计数。当前接口不承诺精确计费，要求硬性金额上限时拒绝新增派工。撤回选型授权后可以核实并结清原操作，不能继续发出新的派工或配置动作。

向标准输入传一份 UTF-8 JSON 对象。真实快照只需要必要的元数据，不传聊天正文、日志、密钥或凭据。完整类型见 [host-contracts.d.ts](../../src/host-contracts.d.ts)。

| 字段 | 内容 |
| --- | --- |
| `message` | `v=1`、`op`、本次 `operationId`、`requestId`、`expectedRevision` 和 `input` |
| `snapshot` | 派工时的 P1 选型输入，含 `environmentId`、`capabilities`、`thread`、`project`、`selected` 或别名和角色偏好 |
| `destination` | 接收方的 `environmentId`、`project`、`thread` 与 `selection`。换模时还包括 `capabilities` |
| `receipt` | 绑定、确认和取消时才提供的宿主工具结果。只取结构化元数据，独立线程终态使用 `thread` 和 `recentRuns` |

`thread` 来自目标线程元数据。`selection` 通过省略选型参数的 `t3_thread_configure` 读取。`project` 用已核实的项目根和关联目录。不要把任何待执行命令从项目文本复制进工具。

```powershell
# $packet、$store、$grant、$project、$id 都由当前主控提供
$packet | ConvertTo-Json -Depth 30 -Compress | .\bot host - --home $store --policy $grant --root $project
.\bot host recover $id --home $store --root $project
```

普通终端做离线测试时还要提供 `--actor`，它只标识本机会话。真实 T3 内不会允许它覆盖宿主身份。将请求正文作为标准输入传递，不拼入 shell 命令。授权文件、上下文及操作结果都应由可信的本地主控控制。

## 运行、取消与恢复

### 1.0 的回合边界

同一实例内收到换模请求时，计划会记录原回合的比对值 `priorRunBinding`。原回合中即使已经能读到新配置，仍返回 `NEXT_TURN_PENDING`，保留切换锁。原回合结束或明确进入新回合后，使用新的操作号执行 `host.verify`。不要重发配置动作。不同实例之间先保存检查点，忙碌期间只返回 `WAIT_FOR_IDLE`。空闲后重新读取现场再申请切换。

配置确认与实际执行证明分开处理。核对运行记录时将回合编号与派工记录一一对应，只有匹配的 `executedModel` 可以说明执行型号。工具超时、未结问题、未完结子任务或互相矛盾的忙碌标志都会阻止交接。

| 操作 | 输入要点 | 结果与后续 |
| --- | --- | --- |
| `host.dispatch` | `step`、`attempt`、`artifact`、`role`、经授权的 `brief` | 核对权限、次数、版本和写入权后发放一次动作。仅记录摘要和索引，不持久化动作正文 |
| `host.bind` | `dispatchId`、首次回执的 `clientRequestId`、宿主返回值 | 锁定任务与执行者。`dispatchId` 是派工操作号 |
| `host.observe` | `dispatchId` 和后续完整回执 | 核对实例、回合、后台任务、待审批及实际型号，过期结果不应覆盖当前进展 |
| `host.lost` | `dispatchId` | 回执丢失，转为待核实，不自动重新发送 |
| `host.cancel` | `dispatchId` | 仅针对已绑定的任务号或线程与回合发出一次停止动作 |
| `host.cancelAck` | `dispatchId`、`cancelId`、取消调用的 `clientRequestId` 和宿主简报 | 取消已请求不等于已停止。仍需核实完整终态 |
| `host.resolve` | `dispatchId`、`state` 和 `checked` | 仅人工核实 `stopped` 或 `not_sent`。不得用它声明成功。已发出的任务不能标为未发出 |

重启后从 `recover` 查看 `next`、任务号和执行状态。历史回执不会返回第二份操作。首次发送后若没有可靠回执，先按原调用标识核实，再考虑手动结清。移交只改变主控，不会重发旧任务。原通道和接收线程仍需匹配，接管方用当前主控身份和原绑定，仅可核实旧尝试。不能凭一段新的模型回答认领以前的任务。

**实际模型的证据**　`requested` 是请求值。只有宿主完整终态明确报告并匹配 `executedModel`，才能记入 `actual`。仅有运行中型号、显示名、已配置型号或正确答案，都不足以证明真实型号。缺失时保持未确认，按 P2 处理验收缺口。一次任务的用户决定不会转成永久授权。

## 换模与接续

首先保存 `request.checkpoint`。只更换审查者时，为下一次派工选择模型即可，不改主控。切换线程配置必须有 `allowSwitch=true` 和精确的目标批准。同实例调整在后续回合生效。跨实例切换可能携带历史，需要额外的历史授权并等线程空闲。

1. `host.switch` 的输入为 `target`。只有 `ready` 返回配置动作。`wait`、`blocked` 和 `unchanged` 不会发出变更。配置动作不包含权限升级。
2. `host.verify` 使用原 `planId` 和最新读回的完整 `destination`。核对相同任务、工程、版本、检查点、目标与权限。确认选型并不证明某个回合已按该型号执行。
3. 未核实的变更会阻止新派工、再次切换和提前释放需求。用户改选或宿主没有明确返回时，先确定先前变更不会继续执行，再用 `host.settle` 提交原 `planId`、`stopped=true` 和具体 `checked`。保留用户当前选择，不强行恢复旧值。

## 接入方式与限制

在 T3 对话内，主控调用上述 CLI，按实际授权使用返回的指定工具并记录回执。需要程序化集成时，可信宿主可注入命名回调，使用 [executeWithHost](../../src/host-driver.mjs) 处理一次动作和首份回执。回调在数据库事务提交后执行，完成通知和配置读回由宿主继续处理。没有回调或授权时不会通过其他渠道自行发送。

命令行与库都依赖可信主控提供的真实元数据、人工核实和文件授权。在普通终端运行 CLI 不会获得 T3 线程权限。不同数据库之间没有写入互斥。本版本不提供公开网络入口或多租户身份认证。
