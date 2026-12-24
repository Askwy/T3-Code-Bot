# Windows 本机安装和回退

适用于本机用户的 T3 Code 目录。使用 Windows x64、PowerShell 7 和 Node.js 24.2 或更高版本。编译面板需要 .NET Framework 编译器，运行实时窗口另需 WebView2 Runtime。请用可信的源码或便携包，在含 `package.json` 的目录运行安装命令。只想在解压目录试用时无需安装。

## 已安装时

```powershell
bot --version
bot doctor --installed
bot panel demo
bot use demo
bot role demo
```

`bot` 通过 T3 的 `bin` 目录运行。若该目录尚未加入 PATH，请使用 `& "$HOME\.t3\bin\bot.cmd" --version`。使用 `.\bot` 时 PowerShell 会运行当前目录下的副本。只有正式启动器设置 `BOT_INSTALL_HOME`，不需要手动配置该变量。

- `bot task list --installed`、`bot task status 需求号 --installed`、`bot task check 需求号 --installed` 和 `bot panel --installed`、`bot find "关键词" --installed` 是显式查询入口。普通终端的任务查询还需指定 `--actor 会话名`，T3 主对话使用当前身份。实际工程目录请用 `--root` 指定。
- 写操作仍需明确指定 `--home`。`bot doctor` 不带 `--installed` 时只检查运行环境。个人角色仍保存在用户主目录的 `.bot`，不和开发任务混放。
- 原版 `dynamic-dev` 的任务和经验保留在新库中。`bot task list` 只展示相符用户与工程的增强记录，不能用它统计原版全部历史。检查原版记录可使用 `dynamic-dev context` 和 `dynamic-dev panel`。

## 首次准备

```powershell
$t3 = Join-Path $HOME '.t3'
node scripts/install.mjs prepare --t3 $t3
node scripts/install.mjs status --t3 $t3
```

准备步骤在临时目录构建、检查应用和示例，再把核对过的程序放进 `bot/program`。不会更改当前入口。安装器优先使用原版缓存的固定 WebView2 包，也接受 `--package` 指定本地 NuGet 包。无缓存时由原构建器从 NuGet 下载并核对固定校验值。遇到未知的同名命令、改动过的旧启动器、已有安装目录或链接时停止，不覆盖它们。

## 切换

关闭旧版进度窗口，停止旧主控、写入脚本及待运行的操作，核实没有未结、等待或排队的需求。关闭窗口本身不能证明写入停止。若当前会话正在用旧队列发布，先完成本次开发和准备步骤，结清该需求，再单独执行激活。

```powershell
node scripts/install.mjs activate --t3 $t3
& (Join-Path $t3 'bin\bot.cmd') doctor --installed
```

激活会将旧版 `dynamic-dev/state.sqlite` 一致地复制到独立的 `bot/records/state.sqlite`，升级副本至版本 4，同时保留旧启动器和 `bot/backup/state.sqlite` 的版本 3 备份。核对两库所有历史表、序列、外键及完整性，再锁定新旧库做最后核对和入口切换。初次安装没有旧库时以空库为基线。检查失败时先保留各份数据，排查原因后使用 `status` 判断状态。

部署不修改系统 PATH、T3 模型或全局偏好。新入口默认使用 `bot/records`，手动设置过 `DYNAMIC_DEV_HOME` 的环境应先检查是否仍指向旧库。不要让启动前已在运行的程序继续向旧库写入。旧面板需要关闭后再用新入口打开。

## 无新写入时回退

```powershell
node scripts/install.mjs rollback --t3 $t3
```

回退前再次核对独立备份、旧库和新库。仅在没有新增内容、无未结任务且入口属于当前安装时才恢复旧启动器，并移除本次生成的短命令。程序、角色、偏好与数据库都会保留。`status` 会显示已准备，未变化时可再次激活。

如果新库已有任务、另一份历史记录发生变化或备份不一致，工具会拒绝回退。按[回退手册](ROLLBACK.md)保存两库、核对差异并在当前库中处理。不要用旧备份覆盖新版，不要手动改数据库版本号。
