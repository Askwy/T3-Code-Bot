# bot 任务记录 · 0.2.0

`bot demo` 仍是模型分工预览。`bot task` 在本机记录一项需求的不同执行尝试、待答问题和验收依据。T3 主控负责真正执行、核实外部结果和停止写入者。记录一条测试命令不会执行这条命令。

## 一分钟试用

在项目的 PowerShell 中运行以下命令。无需建立或升级数据库。

```powershell
.\bot task demo
.\bot task demo --json
.\bot task --help
```

演练在内存中登记同一请求两次、重取执行许可、模拟回执丢失、替换问题、拒绝上轮回答，最后检查本地模型预览并交付。关闭进程后不保留这次演练。完整发行版也可把 `.\bot` 换为相应版本的 `dynamic-dev bot`。

## 在独立工程跑一次真实记录

下面的示例适用于普通 PowerShell 7 终端，从含有 `bot.cmd` 的目录执行。它会在临时目录下新建独立工程和数据库，保留结果方便查看。T3 中的实际主控应使用宿主会话身份，省略 `--actor`。不要把真实对话、登录信息或令牌放入请求、日志和测试命令。

```powershell
$base = Join-Path ([IO.Path]::GetTempPath()) ('bot-trial-' + [guid]::NewGuid().ToString('N'))
$project = Join-Path $base 'work'
$store = Join-Path $base 'records'
New-Item -ItemType Directory -Path $project | Out-Null
$file = Join-Path $project 'sample.mjs'
Set-Content -LiteralPath $file -Value 'export const value = 1' -Encoding utf8
.\bot task init --home $store
$scope = @('--home', $store, '--root', $project, '--actor', 'trial')
function Send-BotTrialMessage([hashtable]$message) {
    $response = $message | ConvertTo-Json -Depth 20 -Compress | .\bot task - @scope
    if ($LASTEXITCODE -ne 0) { throw '请根据报错核对任务状态，保留原操作编号' }
    return $response | ConvertFrom-Json
}

$start = @{
    v = 1
    op = 'request.start'
    operationId = 'trial-start'
    input = @{
        goal = '验证示例脚本'
        paths = @('sample.mjs')
        criteria = @('语法检查通过')
    }
}
$job = Send-BotTrialMessage $start
$id = $job.requestId
.\bot task list @scope
.\bot task status $id @scope
.\bot task check $id @scope

# 由调用方执行实际检查，再写回结果
$log = Join-Path $project 'syntax.txt'
node --check $file *> $log
$exit = $LASTEXITCODE
if ($exit -ne 0) { throw '实际语法检查失败，停止示例交付' }
$evidence = Send-BotTrialMessage @{
    v = 1
    op = 'evidence.add'
    requestId = $id
    operationId = 'trial-evidence'
    expectedRevision = $job.revision
    input = @{
        kind = 'tool'
        criterion = '语法检查通过'
        artifact = $job.artifact
        summary = 'Node 语法检查通过'
        command = 'node --check sample.mjs'
        location = 'syntax.txt'
        exitCode = $exit
    }
}
.\bot task check $id @scope
$done = Send-BotTrialMessage @{
    v = 1
    op = 'request.finish'
    requestId = $id
    operationId = 'trial-finish'
    expectedRevision = $evidence.revision
    input = @{
        artifact = $job.artifact
        result = '已核对示例脚本'
        stopped = $true
    }
}
.\bot task status $id @scope
$done.outcome
$base
```

第一次检查会提示缺少证据，第二次检查应满足条件。最终状态是 `completed`。此后即使文件再次变化，原验收仍绑定 `outcome.artifact`，当前版本单独显示为 `artifact`。`changedSinceDelivery` 为 `true` 时不能把历史通过当成当前通过。

## 操作规则

每次向 `bot task -` 提交一个 UTF-8 JSON 对象，最多 2 MiB。结构定义见 [task-contracts.d.ts](../../src/task-contracts.d.ts)。任务输入不得自行指定主控、用户身份、项目或数据库目录。这个版本面向可信的本机单用户环境，终端的 `--actor` 是会话名，不是跨用户身份认证。

| 操作 | 关键输入与效果 |
| --- | --- |
| `request.start` | `goal`、`paths`、`criteria`，可选 `risk` 为 normal、high 或 weak。返回需求号、状态、修订号、文件版本 |
| `request.status`、`delivery.check` | 只带 `v`、`op` 和 `requestId`。查询不修改需求修订号 |
| `request.report`、`request.checkpoint` | 分工、进展和下一步的字段沿用[原版指南](GUIDE.md)。等待答复期间不接受普通进度更新 |
| `attempt.reserve` | `step`、连续正整数 `attempt`、当前 `artifact`。可附 `role`、`channel` 和 `requested`。仅首次成功预留返回 `mayDispatch=true` |
| `attempt.record` | `attemptId`、`state`，按需附 `taskId`、`workerId`、`actual`、`summary` 和本次核实依据 `checked` |
| `decision.open` | `question`、合法 `choices`。可替换问题，旧编号立即失效。验证缺口另需 `purpose=gap`、`artifact` 和 `criterion` |
| `decision.answer` | `decisionId` 和明确的 `answer`。接受验证缺口使用 `accept`，拒绝使用 `reject`。这不代表 T3 权限审批 |
| `evidence.add` | `artifact`、`criterion`、`summary` 和 `kind`。不同证据要求见下文 |
| `request.takeover` | `checked` 和 `stopped=true`。T3 不可核实时还要有用户的明确移交决定，记录 `confirmedByUser=true` |
| `request.cancel` | `reason`，取得写入权后还需 `stopped=true`。保留文件，不能释放仍有未结执行的需求 |
| `request.finish` | `artifact`、`result`、`stopped=true`。由程序汇总证据和审查，拒绝直接填写通过清单 |

所有写操作都带 `v=1`、`op`、稳定的 `operationId` 和 `input`。首次登记以外的写操作还须带 `requestId` 和最新 `expectedRevision`。命令成功退出 0，失败退出 2，标准错误包含机器可读的原因。`delivery.check` 即使尚未通过也会成功返回一份报告，应检查 `delivery.ready`。

每次开始新的需求请使用新的登记标识。每个后续操作也要在这项需求里使用独立标识。相同标识的原样重发只取回回执。若改变了输入或预计修订号，应先查明旧操作是否已成功，再决定是否发起新操作。权限范围取自当前用户、项目、实际目录和主控，不能在任务正文里更改。普通终端不能冒用已绑定其他 T3 项目的入口。

| 收到的提示 | 下一步 |
| --- | --- |
| `REVISION_CONFLICT` | 用 `status --json` 刷新，核对当前问题、代次和文件状态 |
| `OPERATION_CONFLICT` | 同一操作号对应不同内容，先核对原回执，不能只为绕过冲突改号 |
| `ATTEMPT_PENDING`、`EFFECT_UNKNOWN` | 查执行者与成果。先登记核实后的回执，不直接重发 |
| `DECISION_STALE`、`DECISION_PENDING` | 核对当前待答问题的编号、选项和版本。问题失效时由新主控重提 |
| `ARTIFACT_CHANGED`、`DELIVERY_BLOCKED` | 查看 `check --json` 的 `delivery.blockers`，按当前版本补齐证据 |
| `TASK_STORE_REQUIRED`、`TASK_STORE_INCOMPLETE` | 另选已经初始化的目标。旧库先保留，禁止手工修改版本号 |

## 断线时先做什么

1. 用 `list` 找回任务，再用 `status 需求号 --json` 查看 `recovery`、最近回执、当前文件版本和问题。只有本会话持权且处于 `active` 才能开始新的写入。
2. 回复丢失时，原样重发相同操作。`reused=true` 表示取回原始回执，`appliedRevision` 指明原版本，顶层 `revision` 是当前版本。回执中的旧尝试或问题只用于核对，继续操作前应重新查询。
3. `reserved` 可能已发送，`running` 可能仍有进程，`unknown` 表示结果未明。先查宿主、进程和实际成果。重取回执绝不再次发放派工许可。同一逻辑步骤不得换一个名字来绕过未结状态。
4. 确认未发送、已停止或失败时，记录 `not_sent`、`stopped` 或 `failed` 及 `checked`。成功要有执行者，T3 通道还要实际任务标识。从未知恢复也须提供核实说明。只有已确认终结的步骤才能进入下一代。
5. 提问前应先核实并记录所有未结执行的结果。等待时保留写入权。取消和交付前先核实写入者均已停止。接管保留等待但撤销旧问题，新主控须重新提问。接管不会自动消除未结执行。

## 1.5.2 · 整合记录

任务状态中的 `pendingMerge` 给出尚未确认的本地整合。存在该记录时，继续读取状态或按[恢复步骤](HOST.md#reconcile)核对，禁止重新派工、取消或交付。原主控失联时需要确认停写、用户同意和对应的整合号才能移交对账。整合后的 Git 提交、分支和目录身份会参与验证。请先核实对应版本再申请新的测试尝试。即便文件恢复，已记录失效的尝试仍不能复用。

## 证据与范围

- 版本由指定的项目相对路径、文件存在状态、大小和内容摘要计算，不扫描整个工程。最多 256 项，单文件 16 MiB，总计 64 MiB，目录深度最多 32 层。拒绝越界、目录替代文件、符号链接、联接点和硬链接。文件名应与磁盘上的大小写一致。新建或删除文件也会改变版本。
- `note` 只作说明。`tool` 要有脱敏命令、整数退出码和证据位置。非零退出码或明确失败不能算通过。失败后要通过新尝试重验，不能改称缺口。旧版和旧代次的记录仍可回查。
- `review` 需指向当前版本已成功的审查尝试，填写 `attemptId` 和布尔 `passed`。主控、历史主控与实现者不能自审。高风险或弱证据逐项复核。同一审查覆盖多项时逐项登记。
- 同一成果版本、同一验收项里的并行检查发生冲突时，失败会阻止交付。补测或重新审查必须等失败的检查及和它重叠的检查全部结束后再预留。依据执行先后判断，证据先登记还是后登记不改变结论。无关验收项互不影响。
- `gap` 要说明尚未验证的内容。先登记缺口，再预留和完成针对该项的独立审查。还要由用户对该版本、该项问题明确接受。已接受的缺口单列，不能计作实测成功。若要把失败或缺口更新为测试通过，应在最新结论之后重新预留测试，记录成功回执并用新的 `attemptId` 登记证据。
- 只校验清单中的文件以及已提供的回执。外部结果来源、是否确有授权、清单完整性、文件检查后是否又被外部编辑器改动，仍需主控核实。命令不会主动终止进程或跨厂商调用模型。

## 从版本 3 复制和回退

```powershell
.\bot task migrate --from $oldHome --home $unusedNewHome
```

两个参数都是目录。目标必须不存在，位于源目录之外，并支持硬链接。建议使用本机 NTFS。迁移使用 SQLite 一致性快照，在隔离副本中核对原有记录、外键和完整性。若旧库有尚未合并的日志，会在私有副本中恢复。复制期间如有写入导致源状态变化，保留原库并在写入停止后重试。正式切换之前要停止旧写入者，复核队列与文件。

旧需求保留原规则。只有通过新任务入口登记的需求才使用增强约束。复制库不会接管旧线程，两套库之间没有跨库互斥。**不要让两个数据库同时协调同一工程的真实写入。** 正式安装没有自动升级。未经切换时可继续用原程序和原库。新库已有新增记录时先保留两份数据并核对差异，禁止覆盖或直接降低版本号。
