# bot 环境诊断

解压后在 `bot` 目录运行。Windows PowerShell 7 可直接使用以下命令。

```powershell
.\bot --version
.\bot -v --json
.\bot doctor
.\bot doctor --json
```

版本号取自当前程序根目录的 `package.json`，与终端所在的项目无关。`-v` 与 `--version` 等效，追加 `--json` 时返回 `name` 和 `version`。版本查询无需数据库或 T3。如果清单缺失、损坏或链接到其他文件，请重新解压完整程序包。

在其他系统可运行 `node src/cli.mjs bot doctor`。需要 Node.js 24.2 或以上版本。如果系统找不到 `node`，先安装支持的版本并打开新终端。离线试用无需登录 T3。

## 已安装的 bot

正式安装后，在目标项目根目录用 `bot` 启动。`.\bot` 指向当前目录的本地副本，可能与正式版本不同。`dynamic-dev bot doctor` 也可检查程序。省略 `bot` 会进入原有的 `dynamic-dev doctor`，该命令会打开本机动态开发数据库。

```powershell
bot --version
bot doctor --installed --json
bot task list --installed --actor local-viewer
bot panel --installed --json
bot find "更新后以前的存档打不开了" --installed
```

`--installed` 仅在本次调用中选用安装启动器指定的版本 4 任务库。它与 `--home` 互斥，适用于 `doctor`、`task list`、`task status`、`task check`、`panel`、`find`。查询仍按原有约定核对用户和工程目录。普通终端的任务查询需要 `--actor`，T3 主对话使用宿主身份并省略此项。面板和经验查询需要先有匹配的登记项目。示例、任务写入、初始化、迁移及宿主操作不接受该选项。

受信的启动器会为当前进程绑定 `BOT_INSTALL_HOME`，它应指向正式数据目录的本机绝对路径。请勿将其设置为工程目录或从项目文本复制该变量。没有绑定时，请使用已安装的 `bot`，或显式给出可信的 `--home`。不会自动尝试旧数据库。

## 如何处理检查结果

| 检查项 | 核对内容 | 出现提示或失败时 |
| --- | --- | --- |
| `node`、`sqlite` | Node.js 版本及内置 SQLite 的内存查询 | 核对 Node.js 版本和启动参数，不用安装第三方 SQLite 包 |
| `package`、`preview` | 检查发行清单、运行模块、示例和面板页面。使用随包提供的虚构模型目录预览分工 | 重新解压完整发行包，避免混用不同版本的程序和示例 |
| `desktop` | 识别源码模式，或核对桌面组件及随附声明文件 | 源码模式可直接运行 `.\bot panel demo`。实时窗口请使用 Windows x64 包，并单独确认 WebView2 Runtime 和 .NET Framework 可用 |
| `t3` | 只检查命令入口能否找到 | 如需接入，检查 `T3CODE_CLI_PATH` 指定的绝对路径或终端的 `PATH`。Windows 也会检查 T3 本机目录下的启动器 |
| `taskHome` | 仅在明确给出 `--home` 或 `--installed` 时检查版本 4 任务库 | 确认目标目录、读权限和版本，避免链接或不完整的副本。旧版迁移参见[任务指南](TASKS.md) |

发现 T3 入口只能说明文件存在。诊断不会启动外部命令、请求服务商、核对登录、切换模型或显示本机路径。桌面检查不会启动窗口，也不验证二进制文件的真实性。

## 可选的任务库检查

若已按[任务指南](TASKS.md)建立单独的任务库，可将该目录传给 `--home`。这里的 `$store` 沿用指南中的变量。

```powershell
.\bot doctor --home $store
.\bot doctor --home $store --json
```

不传 `--home` 或 `--installed` 便跳过此项。诊断复用只读结构探针，核对路径、主文件版本、表结构和已有日志的版本标记。不会初始化或迁移目录、生成 SQLite 旁文件、恢复日志或查询任务内容。通过表示结构符合预期，任务本身的状态和交付依据仍需分别核实。

## 命令行返回值

通过和仅含提示时退出码为 `0`。关键检查失败或参数无效时退出码为 `2`。`--json` 在标准输出中返回 `ok` 和 `checks`。每一项含 `id`、`status`、`message`，状态为 `ok`、`warning` 或 `error`。参数无效时改从标准错误输出返回 `INVALID_ARGUMENT`。
