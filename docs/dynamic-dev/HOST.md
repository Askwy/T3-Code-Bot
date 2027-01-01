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

### 1.5.0 · 并行修改同一个项目

继续使用上面的同一份 v4 任务记录。普通会话仍只绑定工程根。这里的每个步骤是一次单独授权的 T3 子任务，主控是唯一整合人。预检需要本机 Git 支持 `merge-tree --write-tree --merge-base` 和 `--no-lazy-fetch`。先用临时仓库跑 `node --test test/parallel-git.test.mjs` 验证。

**先核对计划**。将下列字段合入工程外的授权文件。使用当前的完整基线提交、主控身份和已批准的实际模型。读取范围为整个项目，可写项逐个列出，必须属于建任务时的成果清单。依赖在前，后续步骤用 `after` 引用。依赖只约束执行次序，每棵树仍从同一提交出发。若需要前一步的文件，请先整合，再以新基线开下一项任务。

```json
{
  "parallel": {
    "base": "<完整提交号>",
    "integrator": "current-t3-controller",
    "read": "project",
    "jobs": [
      {"step":"layout","writes":["src/layout.ts"],"model":{"instanceId":"writer","model":"guide","options":{}},"after":[]},
      {"step":"preview","writes":["src/preview.ts"],"model":{"instanceId":"writer","model":"guide","options":{}},"after":[]}
    ]
  },
  "warn": {"project":{"calls":20,"costUsd":5},"implement":{"tokens":80000}}
}
```

1. 用 `bot host plan 需求号 --home 库 --root 项目 --policy 授权文件` 查看分工、依赖和预算。它不预留调用。多个任务要写同一文件时，改为唯一负责人或串行处理。确认并发上限允许同时运行。
2. 通过下述受信宿主适配器提交 `host.dispatch`，指定 `role: "implement"`。仅首次动作带有 `isolation: "worktree"`。1.5.2 起，命令行和普通 JSON 只能预览独立工作树派工。旧用法中的 `destination.worktree.enforced` 无法代替实际宿主检查。
3. 通过可信主控的 `host.bind` 或 `host.observe` 核对任务、子线程和基线。用同环境的 `t3_thread_read` 结果作为 `child` 提供检出目录。首次确认工作树时 HEAD 必须仍在起始提交。缺少检出信息时可暂存任务号用于核查与停止，不能直接用终态补认。成功终态的提交由本机 Git 从同一工作树读回。主控核对实际子任务身份、检出目录与已固化的工作树指纹，再在授权文件的顶层 `results` 数组中逐项提供 `step, dispatchId, taskId, workerId, base, worktree, commit`。工作区须为同仓库已登记的独立绝对路径，提交须是完整编号。提交 `host.integrate`，输入 `{}`。它仅生成 Git 预合并对象和文件清单。若 `preview.ready` 为假，查看 `preview.conflicts` 的文件及责任人，保留用户内容和工作区。修正后重新确认一切回执，以新操作号重做预检。
4. 主控复核 `git diff 基线 预合并树` 和各项提交，确认没有写入者后，选择[单次授权自动整合](#merge)或在预览分支手工合并并提交。手动路径需要以下步骤。禁止覆盖用户改动。用 `host.accept` 和 `{"previewId":"预合并操作号","tree":"预合并树号"}` 比对主目录实际提交及干净状态。这一步只确认整合。查询 `request.status` 获取新成果版本。
5. 每个验收项重新 `attempt.reserve`，运行实际检查后用 `attempt.record` 登记，再用 `evidence.add` 关联新的 `attemptId`、命令、退出码及证据位置。预留、成功结算、登记证据和交付时都会核对整合树。发现验证时版本不符后，该次执行永久失效。恢复文件不能复用这次通过记录。若仍在运行，先核实停止，登记失败或停止回执，再为同一步骤预留下一次验证。高风险仍需独立审查。检查 `delivery.check` 和 `request.finish`。失败或未覆盖的项分别处理。检查范围内的文件变化、未跟踪文件或目录树不一致都会阻止验收。

**停止和保留**。排队项没有执行者才可取消。已预留但未绑定的操作先按原调用号核对，已绑定的运行或待审批项逐项请求停止并等完整终态。已失联的写入者须人工核对。可用 `bot host recover` 找到原派工号、执行者、基线、范围、观察时间和最后一次整合记录。工具不会推送、清理或删除工作树。先核实写入者已停止、成果已保存且与实际整合一致，再由主控处理原工作区。取消后也要保留未合并成果。

### 1.5.2 · 接入宿主工具

命令行继续读取任务库和受信主控提供的操作。需要调用真实 T3 时，由能访问同环境工具的主控使用 [host-driver.mjs](../../src/host-driver.mjs)。工具名取自本机 T3 会话，主控把函数接到对应的工具，不执行来自角色或任务文本的命令。

- 以 `executeWithHost(db, ctx, policy, envelope, tools)` 提交一次操作。主控先按 T3 约定核对可用模型，在 `snapshot` 和 `destination` 传递真实授权的模型、项目、线程和工作区元数据。原生工具包括 `t3_worktree_status`、`t3_worktree_list`、`delegate_task`、`t3_thread_read`、`task_status`、`task_cancel`。只传入这次需要的可信函数。
- 独立工作树写入还需集成方实现 `tools.verifyWorktreeScope`。这是宿主侧的文件范围检查回调。它收到需求、主控、项目、根目录、基线、步骤、模型和读写范围。只有当执行环境能强制落实该范围时，才可返回 `{ isolated: true, enforced: true, read: "project", base, writes }`，其中写入清单经过规范化。不能用常量或角色承诺代替实际约束。T3 提供独立检出和监督模式本身无法证明这一点。未接入、项目根不匹配或无法核实时，返回 `next: "plan"`，不预留调用次数。
- 主控从首次回执绑定唯一任务号、子线程及运行回合。经驱动发出的共享任务与独立工作树任务都需要核对对应的子线程终态。驱动只读取一份最小的线程元数据，不存储对话、原始审批内容或模型输出。失联时从 `bot host recover` 回读原操作。只有找回属于原调用的真实回执，才能以原 `clientRequestId` 和新的 `host.bind` 操作号补绑。不得因超时再次派工。
- 通过 `observeWithHost(db, ctx, policy, {message, receipt}, tools)` 核对迟到的首次回执或后续观察。收到真实完成通知后，也可提供 `{message, completionTaskId}`，其中 `message.op` 是 `host.observe`，`completionTaskId` 必须与已绑定任务相同。驱动只查询一次 `task_status`，再交叉核对最新回合。不要对仍在运行的任务轮询。重复完成通知不会重新触发任务。
- CLI 录入工作树回执时，信封顶层的 `child` 包含同源的 `thread` 和 `recentRuns`。只传必要元数据。工作树路径由线程提供，实际提交来自本机 Git。核对失败或取消终态时也要匹配原工作树。未核实初始检出、出现回合冲突、终态还有后台或待审批工作时，保留现场。停止使用原任务的 `task_cancel`，取消请求本身不足以证明执行者已停。

<a id="merge"></a>

### 1.5.2 · 单次授权自动整合

要求主目录是已检出的本地分支，之前的 `host.integrate` 返回 `preview.ready=true`，并且 `target.ref` 与当前分支一致。核对所有工作树提交、变动文件和差异，确认写入进程、后台作业、编辑器自动修改均已停止。请将以下 **merge** 对象单独添加到工程外的授权文件。使用本次实际的完整标识，数字是预览返回的任务修订号。

```json
{
  "merge": {
    "approved": true, "stopped": true,
    "operationId": "integrate-once", "previewId": "preview-42", "revision": 14,
    "branch": "refs/heads/feature", "base": "<基线提交>", "tree": "<预合并树>"
  }
}
```

保留已核对的 `parallel` 和 `results`。按前面的 `bot host - --home ... --root ... --policy ...` 提交一份信封。以下示意里的需求号、操作号、预览号和目录树须与现场一致。

```json
{
  "message": {
    "v": 1, "op": "host.merge", "requestId": "<需求号>",
    "operationId": "integrate-once", "expectedRevision": 14,
    "input": { "previewId": "preview-42", "tree": "<预合并树>" }
  }
}
```

程序化接入时使用 `await mergeWithHost(db, ctx, policy, envelope)`。底层同步入口 `runHost` 对此操作仅登记意图。手动和自动路径均要求带有目标分支身份的预览。主控先核对工作树、当前分支、预览、范围及总容量，把预览内容制成一个以原基线为父提交的本地提交，不带入执行者的中间历史。记录一次授权后，再以 Git 引用锁复核现场并检出。不会推送、清理任何子工作区或执行用户项目钩子。成功时返回 `next: "retest"`，已自动完成 `host.accept`，仍需对新版本逐项重新测试。重复递交同一操作只回读原记录。

<a id="reconcile"></a>

### 中断后核对原整合

1. 用 `bot host recover` 查看 `pendingMerge` 的操作号、预览、目标分支、基线和预期提交。先核实写入已停，再用 `git status`、`git symbolic-ref HEAD`、`git rev-parse HEAD` 和 `git diff` 核对。不要重发、重置、覆盖、清锁或移除未合并工作区。
2. 若目标提交已完整落地且检出干净，以最新修订和新操作号提交 `host.accept`，在输入中带原 `mergeId`、`previewId` 和 `tree`。若停写后仍是干净的原基线，提交 `host.abortMerge` 和 `{mergeId, stopped: true, checked: "核实依据"}`。此操作仅核销意图，后续整合需要新的预览和批准。
3. 原主控永久不可用时，在核实其退出、全部写入停止并取得用户确认后，以 `request.takeover` 提交 `{mergeId, stopped: true, confirmedByUser: true, checked: "核实依据"}`。接管后仍只允许核对原操作，须用当前主控身份及原项目、环境对账。部分写入、分支改变或用户内容未处理时，保留现场等待人工核对。

### 1.5.0 · 查看用量和预算

`bot host recover 需求号 --home 库 --root 项目` 的 `usage` 给出同一任务库内当前用户、项目及根目录的累计值，以及当前需求及各开发分工、执行者的观测记录。仅汇总已登记的 T3 和原生尝试。调用指已绑定的任务或具备执行者身份的原生尝试，未知结果可能与已绑定调用重叠。所有预留都占次数预算，重试保留历史。

可信主控可随已核实的终态 `host.bind` 或 `host.observe` 在信封顶层附加一次 `meter`，也可在任务关闭前用 `host.usage` 的 `input` 补录 `dispatchId` 与 `meter`。用量须来自同一任务和回合，单次为该回合累计值。示例为 `{"taskId":"task-1","runId":"run-1","source":"reported","tokens":2400,"queueMs":10,"waitMs":500,"runMs":2000}`。估算整条使用 `source: "estimated"`。未知字段省略，费用以 `costUsd` 表示，按美元小数点后八位累计。实际与估算分列，`missing` 记录缺失次数。观察跨度从最早预留到最晚状态更新，执行耗时按次累计。重试次数不代表质量。`quality` 按成果版本列出工具未覆盖的验收项、失败和其他证据编号、重测次数与已交付结论。用 `request.status` 的 `evidence` 对照原因和证据位置。

`warn` 是项目或分工累计预警，在本次派工回执的 `warnings` 返回阈值或缺失提醒。调用按含本次的预留次数，Token 与金额按已有实报加估算。硬性 `maxTokens` 或 `maxCost` 无法事前保证时拒绝发出新动作。已有结果仍可回读和整理。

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
