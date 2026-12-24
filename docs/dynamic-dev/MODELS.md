# 选择模型并保存偏好

`bot use` 控制主控、编码、审查三个开发分工。`bot @角色名` 读取独立的[角色人设和记忆](ROLES.md)。切换分工不会改写角色资料。模型由 T3 目录提供，程序没有厂商优先顺序。

## 只改本次

```powershell
.\bot use demo
.\bot use review --from demo
.\bot use 审查 kite/glide-1 --from demo --option brief=true
.\bot use 编码 iris-a/audit-1 --from demo --option effort=low
```

示例使用虚构目录，初始分工继承当前主控和项目默认。旧命令 `.\bot demo` 仍演示预先指定的本次审查。两者的审查初值有意不同。用 `--json` 可以核对调整前、建议值以及最后生效的分工。

| 想选择的内容 | 写法 |
| --- | --- |
| 指定开发分工 | `lead`、`implement`、`review`，也可用主控、编码、审查 |
| 固定实例与模型 | `iris-b/audit-1`，或分别使用 `--instance iris-b --model audit-1` |
| 绑定已选模型或别名当前指向的具体实例 | `selected` 或 `"@review-choice"` |
| 每次跟随当前线程或项目默认 | `current` 或 `default` |
| 取消这一层的自定义值 | `reset`，下层偏好重新可见 |
| 参数 | `--option effort=low`，可重复用于不同参数。`true` 和 `false` 解析为布尔值，其他值保持字符串 |

带 `/` 的模型名和实例名可能产生相同组合，请分开传两者。需要区分字符串 `"true"` 和布尔值时，可将带类型的选择放在快照的 `selected` 中。别名指向的实例不会跟随之后的别名改动，动态跟随请使用 `current` 或 `default`。

## 在两个终端之间保存

在含 `bot.cmd` 的目录用 PowerShell 7 执行。以下操作会在用户主目录的 `.bot` 下增加独立的偏好库，示例的环境名是 `demo`。

```powershell
$personal = New-Item -ItemType Directory -Path (Join-Path $HOME '.bot') -Force
$argsForDemo = @('--from', 'demo', '--prefs', $personal.FullName, '--root', $PWD.Path)
.\bot use review iris-b/audit-1 --option effort=high @argsForDemo --save
.\bot use @argsForDemo
.\bot use review kite/glide-1 @argsForDemo
.\bot use @argsForDemo
.\bot use review reset @argsForDemo --save
```

第二次查看时仍显示 `iris-b/audit-1`，因为临时改选没有 `--save`。最后一条只清除项目的审查偏好。查看或试选不建库。指定 `--save` 时必须给出工程外已存在的可信 `--prefs` 目录。首次建库使用同目录硬链接完成原子发布，建议使用本地 NTFS。偏好与任务库是独立文件，无需为此迁移数据库。

- 默认预览作用域为本次。保存和重置默认作用于当前项目。`--scope thread` 只在绑定当前 T3 主对话时可用。`--scope global` 只在同一台机器、同一用户及同一环境内生效。本次 `request` 无法持久化。
- 每个分工分别按本次、线程、项目、全局、默认顺序选择。同一层内明确提供的快照规则和指令优先。请注意 `shadowed` 提示，检查 `preview.roles` 中实际会采用的值。无效或截断的选型不会自动改投其他服务商。
- `--revision 0` 表示仅接受这一层尚未发生过变更。需要跨步骤修改时先读取 `revisions` 中的对应数字，写入时带上它。清除后仍保留版本号。过期请求被拒绝，重复保存相同设置不会改写。
- `--prefs` 和 `--root` 是主控提供的可信参数。`--root` 默认为进程工作目录，建议明确指定真实工程根。选型记录按本机用户、环境、规范化目录及适用的线程分隔。不同工作目录分开使用。偏好不会授予额外的模型、工具、预算或数据访问权。

## 接入当前 T3 目录

`--from` 支持文件、`-` 标准输入或 `demo`。普通请求采用[模型预览协议](../../src/contracts.d.ts)。`--t3` 接收由主控整理的脱敏元数据。使用偏好时需显式提供 `environmentId`。以下用虚构输入演示标准输入。

```powershell
$d = Get-Content -LiteralPath examples/demo.json -Raw -Encoding utf8 | ConvertFrom-Json
$snapshot = @{
  environmentId = 'demo'
  capabilities = $d.capabilities
  thread = @{ modelSelection = $d.currentThread }
  project = @{ defaultModelSelection = $d.projectDefault }
  selected = $d.selected
}
$snapshot | ConvertTo-Json -Depth 20 -Compress | .\bot use review selected --from - --t3
```

按[主控指引](GUIDE.md#bot)取得当前可用的目录，不要将包含密钥、实际消息或其他用户数据的原始对象传入。`bot models`、`bot preview` 和 `bot use` 都仅在显式指定 `--prefs` 时读取偏好。普通终端不主动访问真实服务。只应在用户明确表示“以后在本项目用这个模型”等保存意图时执行 `--save`。

## 对实际执行的影响

`bot use` 绝不自动配置 T3 或调用模型。主控更换需在允许的回合边界读回核实。后续执行由 T3 主控按[宿主指南](HOST.md)核实原任务与授权。在向 `bot host -` 提交 `host.dispatch` 时，可显式传入 `--prefs 目录`。指定读取偏好却找不到该分工的记录时会拒绝派工。主控快照和明确的更高层选择仍优先。其他操作无需、也不接受该参数。

每个新派工都会重新检查授权实例、参数、资料范围、尝试、调用次数和成果版本。已有操作号的重放只返回原记录，后续换模不会重新发放旧操作。不要把本地选择回执当作实际模型证明。

停用时移除 `--prefs` 即可。偏好文件 `bot-preferences.sqlite` 为本地明文数据库，备份或迁移时使用一致性副本，单独保管。勿提交、共享或将该文件当作 T3 账号库。
