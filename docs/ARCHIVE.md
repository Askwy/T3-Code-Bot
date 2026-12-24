# 1.4.0 本机统一档案

只在面板里聊天时，可以继续用现有本地资料。需要在同一台电脑上从命令行更正面板的角色记忆时，再启用统一档案。这个操作不安装全局命令，不启动项目工作流或模型。

## 升级前

面板和命令行配套使用 1.4.0。旧版的项目和跨项目记录可直接读取。先停止旧版服务并保留离线副本。第一次写入新版知识、屏蔽状态或永久遗忘标记时，程序会在事务内升级档案格式。旧版服务不能继续访问升级后的主表。请保留新版 `roles.sqlite` 和同目录的 `erasures.sqlite`。停止所有写入进程后再复制完整档案目录。

## 首次连接

1. 在本机 T3 已登记的项目内打开 Bot。点击顶部的数据库图标，核对项目目录，选中并复制“项目绑定参数”框中 `--binding` 后面的值。这里只包含环境和项目标识，不含连接码。远程环境和无操作权限的项目不提供连接入口。
2. 在本版解压出的 `bot` 目录或仓库根打开 PowerShell 7，执行下面的命令。输入面板显示的项目根目录和绑定值。请使用 Node.js 24.2 或以上版本。

```powershell
$project = Read-Host '输入面板显示的项目根目录'
$binding = Read-Host '只粘贴 --binding 后面的值'
$scope = @('--root', $project, '--binding', $binding)
node .\src\bot.mjs archive serve @scope
```

3. 把命令行输出的临时连接码填入同一项目面板的密码框，点击“连接并预览迁移”。连接码只交给本机可信的面板，勿发给模型、截图或写进命令参数。
4. 先核对角色、数量、范围和冲突，再点“备份并合并”。如果只使用非空的统一档案，选择“仅使用已有档案”。同名不同身份不能靠名字合并。普通删除的键需单独决定是否恢复。永久遗忘标记会单独核对，若目标档案已有同名项，需明确选择保留目标值或同步永久遗忘。同步遗忘会清理对应的受管备份，且不能撤销。
5. 前台命令运行期间，面板可读取和编辑统一档案。按 Ctrl+C 停止连接。再次打开客户端或换一台本机服务进程，需要重新取得连接码。断开后，已经迁移的项目不会自动回到旧档案。

当同步永久遗忘会让同名跨项目值再次可用时，面板会先按合并结果列出回退内容。选择「同步永久遗忘并继续屏蔽同名跨项目值」可阻止回退。请核对最终值再确认。选择「保留现有」不会因迁入项的旧屏蔽状态改变当前值。命令行预览可在 `preview` 中带上 `choices` 再核对 `fallbacks`。项目遗忘冲突的 `mask` 选项表示同步并屏蔽。

**切换前注意**　角色人设和跨项目记忆在同一环境内共用。第一次提交迁移会将这个环境的旧版面板资料标为只读。其他项目需分别用各自的绑定参数与真实根目录连接同一份统一档案。要继续完全独立使用，请在提交前取消。建议先手动导出重要的人设和记忆，关闭旧版本客户端。

预览会检查容量，存在冲突时还会按最终选择再检查一次。统一档案总量上限为 2 MiB，单次传输上限为 4 MiB，每位角色的合并视图最多 1000 条。单层仍为 200 条、256 KiB。若本次事务明确回滚，面板只解除本次首次连接建立的冻结。回执丢失或原本已冻结时，保留原状态，重新连接同一档案核对。

## 命令行读写

另开 PowerShell，进入同一版程序目录，重新执行上面前三行来设置 `$scope`。下面的例子使用虚构角色，修改前先确认自己选对了项目。当前 CLI 和面板共用修订号。若中途有人更新档案，命令会拒绝旧版本，先重新读取再决定如何合并。

```powershell
node .\src\bot.mjs role list @scope
$before = node .\src\bot.mjs role memories 小岚 @scope --json | ConvertFrom-Json
$before.entries
# 仅当这个键已经存在且确实要更正时运行
node .\src\bot.mjs role correct 小岚 字幕布局 主语言在上 @scope --revision $before.revision
```

首次添加用 `remember`，移除用 `forget`。共享范围需要显式指定 `--shared`。面板可点击“刷新档案”核对结果。发送前会再次检查档案版本，连不上或修订已变时保留草稿，不附带过时资料发出。只想发送手写文字，请另开 T3 空白原生对话，不要靠关闭记忆开关去掉人设。

不传绑定参数的 `bot role` 继续使用独立的旧版 Markdown。旧版全局命令可能来自另一份安装，不会自动切换。若已知环境和项目 ID，也可用 `--environment` 加 `--project` 代替 `--binding`。

### 纠正和永久遗忘

绑定命令的 `role chat` 和 `role recall` 会给出命中说明、未决分歧和省略数。只读授权在当前项目中生效。需要授予或重新确认接收人时请用 1.4.0 面板。命令行更改已分享的正文会撤销对原值的授权。更正跨项目经验需要回到面板重新复核。

- 普通 `role forget` 保留既有迁移备份。需要永久遗忘时，在同一命令上加 `--permanent`。该选项只对绑定档案有效。
- 删除项目前先用 `role memories 小岚 --shared` 查看同名偏好。存在同名值时，显式选择 `--mask-shared` 在本项目屏蔽或 `--use-shared` 恢复使用。修改需要刚读到的 `--revision`。删除跨项目值本身需另行指定 `--shared`。
- JSON 入口的 `role.forget` 可带布尔值 `permanent` 和 `maskShared`。整个操作限定在指定角色和范围内。永久遗忘不会删除 T3 历史、其他人已收到的摘录、外部 Markdown、冻结的原客户端或离线备份。

## 迁入旧 CLI 资料

优先用面板已有的 `SOUL.md` 和 `MEMORY.md` 导入预览。也可以显式指定一个旧角色与目标 ID。以下命令只查看差异，不提交。

```powershell
$target = node .\src\bot.mjs role show 小岚 @scope --json | ConvertFrom-Json
$plan = node .\src\bot.mjs archive legacy --name 小岚 --id $target.id @scope | ConvertFrom-Json
$plan.preview
```

使用 `archive legacy` 需要旧版 Markdown 中存在对应名字。旧档案没有职责和头像，默认值与面板不同会产生人设冲突。未核对的冲突不要强制写入。原始 Markdown 不会被删除。

## 备份、重开与恢复

每次合并会备份合并前的人设和当前范围下各自持有的记忆。只读授权副本不会进备份。恢复时保留对应的来源、时效和屏蔽信息，接收角色需重新确认。初次迁入空库的旧面板资料仍留在原客户端。可用以下命令在本机预览恢复，避免将输出写进项目或粘贴到对话中。

```powershell
node .\src\bot.mjs archive backups @scope
$id = Read-Host '选择上面列出的一份备份编号'
$data = node .\src\bot.mjs archive backup --id $id @scope | ConvertFrom-Json
$plan = @{op='preview'; data=$data} | ConvertTo-Json -Depth 16 -Compress |
  node .\src\bot.mjs archive - @scope | ConvertFrom-Json
$plan.conflicts
```

恢复是合并。未出现在备份里的新条目保留。每条冲突可用 `keep` 保留当前值，或 `incoming` 明确采用迁入项。记忆也可用 `@{rename='新标题'}` 改名并存。身份不符和永久遗忘的旧键只能跳过。预览中的 `erased` 表示统一档案已永久遗忘，`erasure` 表示当前客户端的遗忘标记与统一档案中的现有记录有冲突。后者选择 `keep` 会明确重新采用统一档案值，选择 `incoming` 会同步永久遗忘。客户端迁移另需确认 `confirmErasures`。示例先保留现有冲突值，仅当确实需要补回缺少的项目时才执行最后一行。

```powershell
$choices = @{}
foreach ($item in $plan.conflicts) { $choices[$item.index] = 'keep' }
$request = @{op='merge'; data=$data; choices=$choices; expectedRevision=$plan.revision; operationId=[guid]::NewGuid().ToString()}
$request | ConvertTo-Json -Depth 16 -Compress | node .\src\bot.mjs archive - @scope
```

同一操作重试须保留原请求和操作号。中断后先在同一份档案中重新预览。切勿为了解除只读提示而删除浏览器存储、另建空库或改用其他项目。项目真实目录改变时会拒绝沿用原绑定，请先回原目录确认和导出。新项目只能通过用户选择的资料重新导入。

## 数据边界

- 角色、记忆和迁移备份默认以本机明文保存在用户主目录下的 `.bot/archives`。可指定工程外的 `--home`，两个入口必须一致。永久遗忘清理相关的受管迁移备份。请保留最新的独立遗忘代次库，勿以旧主文件直接覆盖当前档案。若连同所有遗忘记录一起恢复整套旧副本，本机无法判别此后的删除。见[知识与遗忘](KNOWLEDGE.md)。
- 服务只监听本机回环地址的临时端口，限制在启动时确定的环境、项目和真实目录。面板用临时连接码保护请求与回执。不要把连接码转交给其他应用。连接码只保留在当前页面内存中。
- 模型默认值、会话关联和可选的持久草稿保存在当前客户端，不会通过这项功能自动搬到另一台电脑。不要把私人客户端目录或整个档案数据库发给别人。
- 回退前端与恢复资料是两件事。切回不支持统一档案的旧前端后，只能看到旧资料，避免在旧版继续写入造成分叉。
