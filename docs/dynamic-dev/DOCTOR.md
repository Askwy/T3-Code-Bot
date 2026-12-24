# bot 环境诊断

解压后在 `bot` 目录运行。Windows PowerShell 7 可直接使用以下命令。

```powershell
.\bot doctor
.\bot doctor --json
```

在其他系统可运行 `node src/cli.mjs bot doctor`。需要 Node.js 24.2 或以上版本。如果系统找不到 `node`，先安装支持的版本并打开新终端。离线试用无需登录 T3。

通过安装版启动时，使用 `dynamic-dev bot doctor`。省略 `bot` 会进入原有的 `dynamic-dev doctor`，该命令会打开本机动态开发数据库。

## 如何处理检查结果

| 检查项 | 核对内容 | 出现提示或失败时 |
| --- | --- | --- |
| `node`、`sqlite` | Node.js 版本及内置 SQLite 的内存查询 | 核对 Node.js 版本和启动参数，不用安装第三方 SQLite 包 |
| `package`、`preview` | 检查命令入口、示例和面板页面。使用随包提供的虚构模型目录预览分工 | 重新解压完整发行包，避免混用不同版本的程序和示例 |
| `desktop` | 识别源码模式，或核对桌面组件及随附声明文件 | 源码模式可直接运行 `.\bot panel demo`。实时窗口请使用 Windows x64 包，并单独确认 WebView2 Runtime 和 .NET Framework 可用 |
| `t3` | 只检查命令入口能否找到 | 如需接入，检查 `T3CODE_CLI_PATH` 指定的绝对路径或终端的 `PATH`。Windows 也会检查 T3 本机目录下的启动器 |
| `taskHome` | 仅在明确给出 `--home` 时检查版本 4 任务库 | 确认目标目录、读权限和版本，避免链接或不完整的副本。旧版迁移参见[任务指南](TASKS.md) |

发现 T3 入口只能说明文件存在。诊断不会启动外部命令、请求服务商、核对登录、切换模型或显示本机路径。桌面检查不会启动窗口，也不验证二进制文件的真实性。

## 可选的任务库检查

若已按[任务指南](TASKS.md)建立单独的任务库，可将该目录传给 `--home`。这里的 `$store` 沿用指南中的变量。

```powershell
.\bot doctor --home $store
.\bot doctor --home $store --json
```

不指定目录便跳过此项。检查复用只读结构探针，核对路径、主文件版本、表结构和已有日志的版本标记。不会初始化或迁移目录、生成 SQLite 旁文件、恢复日志或查询任务内容。通过表示结构符合预期，任务本身的状态和交付依据仍需分别核实。

## 命令行返回值

通过和仅含提示时退出码为 `0`。关键检查失败或参数无效时退出码为 `2`。`--json` 在标准输出中返回 `ok` 和 `checks`。每一项含 `id`、`status`、`message`，状态为 `ok`、`warning` 或 `error`。参数无效时改从标准错误输出返回 `INVALID_ARGUMENT`。
